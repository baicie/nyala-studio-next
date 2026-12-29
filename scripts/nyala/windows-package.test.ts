/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { withInstallationLock } from './install-windows.ts';
import { checkPackageOutput } from './package-output.ts';
import { describePackage, inspectTree, verifyReceipt, verifyInstalled, writeReceipt } from './windows-package.ts';
import { WindowsReplacement } from './windows-replace.ts';

const commit = 'a'.repeat(40);
const version = '1.0.0-rc.6';

for (const [platform, portable] of [['win32-x64', 'data'], ['darwin-arm64', 'nyala-studio-portable-data']]) {
	test(`protect portable profiles before gulp cleans the shared ${platform} output`, t => {
		const root = mkdtempSync(join(tmpdir(), 'nyala shared '));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const output = join(root, 'VSCode-' + platform);
		checkPackageOutput(output);
		mkdirSync(output);
		checkPackageOutput(output);
		const profile = join(output, portable);
		mkdirSync(profile);
		const marker = join(profile, 'settings.json');
		writeFileSync(marker, 'user settings');
		assert.throws(() => checkPackageOutput(output), /portable/i);
		assert.equal(readFileSync(marker, 'utf8'), 'user settings');
	});
}

test('shared package output rejects directory junctions and dangling portable links', t => {
	const root = mkdtempSync(join(tmpdir(), 'nyala junction '));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const output = join(root, 'output');
	mkdirSync(output);
	const alias = join(root, 'alias');
	symlinkSync(output, alias, 'junction');
	assert.throws(() => checkPackageOutput(alias), /Unsafe/);
	symlinkSync(join(root, 'missing'), join(output, 'Code-Portable-Data'), 'junction');
	assert.throws(() => checkPackageOutput(output), /portable/i);
});

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), 'nyala win \u672c\u673a '));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const app = join(root, 'Nyala Studio');
	const setup = join(root, 'Setup.exe');
	const receipt = join(root, 'receipt.json');
	const product = { ...JSON.parse(readFileSync(new URL('../../product.json', import.meta.url), 'utf8')), commit, version, target: 'user' };
	const productFile = join(app, 'resources/app/product.json');
	const runtime = join(app, 'nyala-runtime.exe');
	const binary = Buffer.alloc(512);
	binary.write('MZ');
	binary.writeUInt32LE(128, 60);
	binary.write('PE\0\0', 128);
	binary.writeUInt16LE(0x8664, 132);
	binary.writeUInt16LE(2, 150);
	binary.writeUInt16LE(0x20b, 152);
	for (const file of ['out/main.js', 'out/vs/workbench/workbench.desktop.main.js', 'extensions/nyala-postgresql/package.json', 'extensions/nyala-mysql/package.json']) {
		const path = join(app, 'resources/app', file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, '{}');
	}
	writeFileSync(productFile, JSON.stringify(product));
	writeFileSync(join(app, 'resources/app/package.json'), JSON.stringify({ name: 'Nyala Studio', main: './out/main.js', version }));
	writeFileSync(runtime, binary);
	writeFileSync(join(app, 'Nyala Studio.exe'), binary);
	writeFileSync(setup, 'installer');
	return { root, app, setup, receipt, runtime, binary, productFile, product };
}

test('Windows package binds the installer and extracted files to this commit', t => {
	const f = fixture(t);
	const identity = describePackage(f.app, commit);
	writeReceipt(f.receipt, f.setup, identity);
	const expected = verifyReceipt(f.receipt, f.setup, commit);
	verifyInstalled(f.app, expected);
	assert.throws(() => verifyReceipt(f.receipt, f.setup, 'b'.repeat(40)));
	appendFileSync(f.setup, 'changed');
	assert.throws(() => verifyReceipt(f.receipt, f.setup, commit));
	appendFileSync(f.runtime, 'changed');
	assert.throws(() => verifyInstalled(f.app, expected));
});

test('reject a missing or stale Extension API version even when the product version and commit match', t => {
	const f = fixture(t);
	for (const extensionApiVersion of [undefined, '0.0.0']) {
		writeFileSync(f.productFile, JSON.stringify({ ...f.product, extensionApiVersion }));
		assert.throws(() => describePackage(f.app, commit), /extensionApiVersion/);
	}
});

test('reject wrong architecture, DLL, malformed header and missing sidecar', t => {
	const f = fixture(t);
	for (const [offset, value] of [[132, 0xaa64], [150, 0x2002], [152, 0x10b], [60, 0xffff], [128, 0]]) {
		const broken = Buffer.from(f.binary);
		broken.writeUInt16LE(value, offset);
		writeFileSync(f.runtime, broken);
		assert.throws(() => describePackage(f.app, commit));
	}
	rmSync(f.runtime);
	assert.throws(() => describePackage(f.app, commit));
});

test('reject unrelated products, version mismatch, wrong commit and portable data', t => {
	const f = fixture(t);
	for (const invalid of [{ nameShort: 'Other' }, { target: 'system' }, { version: '1.0.0' }, { commit: 'c'.repeat(40) }, { win32x64UserAppId: 'other' }]) {
		writeFileSync(f.productFile, JSON.stringify({ ...f.product, ...invalid }));
		assert.throws(() => describePackage(f.app, commit));
	}
	writeFileSync(f.productFile, JSON.stringify(f.product));
	mkdirSync(join(f.app, 'data'));
	assert.throws(() => describePackage(f.app, commit));
});

test('reject junctions and invalid or incomplete receipts', t => {
	const f = fixture(t);
	const bundle = describePackage(f.app, commit);
	const alias = join(f.root, 'alias');
	symlinkSync(f.app, alias, 'junction');
	assert.throws(() => describePackage(alias, commit));
	for (const invalid of ['{}', '{', 'x'.repeat(8192), JSON.stringify({ schemaVersion: 5, bundle }), JSON.stringify({ schemaVersion: 1, bundle: { commit } })]) {
		writeFileSync(f.receipt, invalid);
		assert.throws(() => verifyReceipt(f.receipt, f.setup, commit));
	}
});

function installation(t: TestContext, stopped = () => { }) {
	const f = fixture(t);
	const source = join(f.root, 'source');
	const journal = join(f.root, 'install.json');
	const installer = new WindowsReplacement(f.app, journal, stopped);
	const asset = join(f.app, 'resources', 'asset');
	writeFileSync(asset, 'original content');
	const original = describePackage(f.app, commit);
	writeReceipt(f.receipt, f.setup, original);
	cpSync(f.app, source, { recursive: true });
	for (const name of ['unins000.exe', 'unins000.dat']) {
		writeFileSync(join(f.app, name), 'original ' + name);
	}
	installer.record(verifyReceipt(f.receipt, f.setup, commit));
	const nextCommit = 'b'.repeat(40);
	writeFileSync(join(source, 'resources/app/product.json'), JSON.stringify({ ...f.product, commit: nextCommit }));
	writeFileSync(join(source, 'resources/asset'), 'new content');
	appendFileSync(f.setup, 'rebuilt');
	writeReceipt(f.receipt, f.setup, describePackage(source, nextCommit));
	const next = verifyReceipt(f.receipt, f.setup, nextCommit);
	const id = () => lstatSync(f.app, { bigint: true }).ino;
	return { ...f, source, asset, journal, original, installer, next, id };
}

test('same-version rebuild with a different commit rolls back a failed smoke and retries offline', t => {
	const f = installation(t);
	const previous = f.id();
	const profile = join(f.root, 'settings.json');
	writeFileSync(profile, 'settings');
	const journal = readFileSync(f.journal);
	assert.throws(() => f.installer.replace(f.source, f.next, () => {
		verifyInstalled(f.app, f.next);
		assert.notEqual(f.id(), previous);
		throw new Error('injected failure');
	}), /injected failure/);
	assert.equal(f.id(), previous);
	assert.deepStrictEqual(readFileSync(f.journal), journal);
	verifyInstalled(f.app, f.original);
	f.installer.replace(f.source, f.next, () => verifyInstalled(f.app, f.next));
	f.installer.recover();
	assert.notEqual(f.id(), previous);
	assert.equal(readFileSync(f.asset, 'utf8'), 'new content');
	assert.equal(readFileSync(profile, 'utf8'), 'settings');
	assert.equal(readFileSync(join(f.app, 'unins000.dat'), 'utf8'), 'original unins000.dat');
	assert(!existsSync(f.app + '.incoming') && !existsSync(f.app + '.previous'));
	assert(!readdirSync(f.root).some(name => name.includes('.retired-')));
});

test('Inno exclusions only apply to the source tree, never to user content', t => {
	const f = installation(t);
	for (const path of ['tools', 'appx', 'bin/copilot-shim']) {
		mkdirSync(join(f.source, path), { recursive: true });
		writeFileSync(join(f.source, path, 'file'), 'excluded');
	}
	verifyInstalled(f.source, f.next, inspectTree(f.source, true));
	assert.throws(() => inspectTree(f.source), /excluded/);
	f.installer.replace(f.source, f.next, () => verifyInstalled(f.app, f.next));
	assert(!existsSync(join(f.app, 'tools')));
});

test('an unverified partial copy is preserved and cannot become the live app', t => {
	const f = installation(t);
	const original = f.id();
	const incoming = f.app + '.incoming';
	mkdirSync(incoming);
	writeFileSync(join(incoming, 'partial'), 'interrupted');
	assert.throws(() => f.installer.replace(f.source, f.next, assert.fail), /Untracked/);
	assert.throws(() => f.installer.recover(), /Untracked/);
	assert.equal(readFileSync(join(incoming, 'partial'), 'utf8'), 'interrupted');
	assert.equal(f.id(), original);
	renameSync(incoming, join(f.root, 'saved'));
	f.installer.recover();
	verifyInstalled(f.app, f.original);
});

test('reject running apps and changed Inno file lists before moving anything', t => {
	let running = true;
	const f = installation(t, () => assert(!running, 'running'));
	const before = f.id();
	assert.throws(() => f.installer.replace(f.source, f.next, assert.fail), /running/);
	running = false;
	assert.throws(() => f.installer.replace(f.source, { ...f.next, version: '1.0.0' }, assert.fail), /same candidate/);
	writeFileSync(join(f.source, 'extra'), 'not registered for uninstall');
	assert.throws(() => f.installer.replace(f.source, f.next, assert.fail), /verified Windows build/);
	const changed = describePackage(f.source, f.next.commit);
	assert.throws(() => f.installer.replace(f.source, changed, assert.fail), /file list/);
	assert.equal(f.id(), before);
	assert(!existsSync(f.app + '.incoming'));
});

test('protect unknown files, hard links, junctions, modified installer files and replaced directories', t => {
	const f = installation(t);
	const replace = () => f.installer.replace(f.source, f.next, assert.fail);
	const marker = join(f.app, 'mine');
	writeFileSync(marker, 'keep');
	assert.throws(replace, /user files/);
	assert.equal(readFileSync(marker, 'utf8'), 'keep');
	rmSync(marker);
	linkSync(f.asset, marker);
	assert.throws(replace, /link/);
	rmSync(marker);
	symlinkSync(f.root, marker, 'junction');
	assert.throws(replace, /link/);
	rmSync(marker);
	const uninstall = join(f.app, 'unins000.exe');
	appendFileSync(uninstall, 'changed');
	assert.throws(replace, /Unexpected application/);
	writeFileSync(uninstall, 'original unins000.exe');
	const old = join(f.root, 'relocated');
	renameSync(f.app, old);
	cpSync(old, f.app, { recursive: true });
	assert.throws(replace, /directory was replaced/);
	assert(!existsSync(f.app + '.incoming'));
});

test('interrupted switch can be recovered twice and refuses a foreign backup or parent', t => {
	const f = installation(t);
	const original = f.id();
	const module = new URL('./windows-replace.ts', import.meta.url);
	const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval', `
		import { WindowsReplacement } from '${module}';
		const installer = new WindowsReplacement(process.argv[1], process.argv[2], () => {});
		installer.replace(process.argv[3], JSON.parse(process.argv[4]), () => process.exit(47));
	`, f.app, f.journal, f.source, JSON.stringify(f.next)], { encoding: 'utf8', timeout: 30_000 });
	assert.equal(child.status, 47, child.stderr);
	const staged = f.id();
	assert.notEqual(staged, original);
	const foreign = new WindowsReplacement(join(f.source, 'Nyala Studio'), f.journal, () => { });
	assert.throws(() => foreign.recover(), /Wrong installation directory/);
	const backup = f.app + '.previous';
	const moved = join(f.root, 'moved');
	renameSync(backup, moved);
	cpSync(moved, backup, { recursive: true });
	assert.throws(() => f.installer.recover(), /directory was replaced/);
	assert.equal(f.id(), staged);
	rmSync(backup, { recursive: true });
	renameSync(moved, backup);
	f.installer.recover();
	f.installer.recover();
	assert.equal(f.id(), original);
	verifyInstalled(f.app, f.original);
});

test('exclusive installer lock rejects concurrent entry and releases on failure', async () => {
	const id = 'nyala-test-' + process.pid;
	const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\' + id : join(tmpdir(), id);
	const active = createServer();
	active.listen(pipe);
	await once(active, 'listening');
	try {
		await assert.rejects(withInstallationLock(pipe, assert.fail), /EADDRINUSE|EACCES|EPERM/);
	} finally {
		active.close();
		await once(active, 'close');
	}
	await assert.rejects(withInstallationLock(pipe, () => assert.fail('injected')), /injected/);
	await withInstallationLock(pipe, () => { });
});

// Inject a crash or a file-system race only in the disposable child process.
function interrupt(f: ReturnType<typeof installation>, fault: string, rollback = false) {
	const module = new URL('./windows-replace.ts', import.meta.url);
	return spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '--eval', `
		import fs from 'node:fs';
		import { dirname, join } from 'node:path';
		import { syncBuiltinESMExports } from 'node:module';
		import { WindowsReplacement } from '${module}';
		const [, app, journal, source, next] = process.argv;
		${fault}
		syncBuiltinESMExports();
		const installer = new WindowsReplacement(app, journal, () => {});
		installer.replace(source, JSON.parse(next), () => { if (${rollback}) throw new Error('injected failure'); });
	`, f.app, f.journal, f.source, JSON.stringify(f.next)], { encoding: 'utf8', timeout: 30_000 });
}

test('do not overwrite a journal changed by an earlier writer during staging', t => {
	const f = installation(t);
	const original = f.id();
	const child = interrupt(f, `
		const copy = fs.copyFileSync;
		fs.copyFileSync = (...args) => {
			copy(...args);
			const state = JSON.parse(fs.readFileSync(journal));
			state.original.commit = 'c'.repeat(40);
			fs.writeFileSync(journal, JSON.stringify(state));
		};
	`);
	assert.match(child.stderr, /journal changed during staging/);
	assert.equal(JSON.parse(readFileSync(f.journal, 'utf8')).original.commit, 'c'.repeat(40));
	assert.equal(f.id(), original);
	assert(!existsSync(f.app + '.previous'));
});

for (const fault of ['after retirement', 'during deletion', 'on rollback']) {
	test('verified installation and retry survive interruption ' + fault, t => {
		const f = installation(t);
		const rollback = fault === 'on rollback';
		const warn = t.mock.method(console, 'warn', (..._args: unknown[]) => { });
		const child = interrupt(f, fault === 'after retirement' ? `
			const rename = fs.renameSync;
			fs.renameSync = (from, to) => {
				rename(from, to);
				if (to.includes('.retired-')) process.exit(48);
			};
		` : `
			const remove = fs.unlinkSync;
			fs.unlinkSync = file => {
				remove(file);
				if (file.includes('.retired-')) {
					if (${rollback}) throw new Error('EBUSY');
					process.exit(48);
				}
			};
		`, rollback);
		if (rollback) {
			assert.match(child.stderr, /Cleanup incomplete.*retired-.*EBUSY/);
			assert.match(child.stderr, /injected failure/);
		} else {
			assert.equal(child.status, 48, child.stderr);
		}
		const retired = readdirSync(f.root).filter(name => name.includes('.retired-'));
		assert.equal(retired.length, 1);
		const marker = join(f.root, retired[0], 'user-owned');
		writeFileSync(marker, 'keep');
		f.installer.recover();
		assert(warn.mock.calls.some(call => call.arguments.includes(join(f.root, retired[0]))));
		verifyInstalled(f.app, rollback ? f.original : f.next);
		f.installer.replace(f.source, f.next, () => verifyInstalled(f.app, f.next));
		assert.equal(readFileSync(marker, 'utf8'), 'keep');
		assert.deepStrictEqual(readdirSync(f.root).filter(name => name.includes('.retired-')), retired);
	});
}

test('cleanup preserves managed files changed after the directory was isolated', t => {
	const f = installation(t);
	const child = interrupt(f, `
		const remove = fs.unlinkSync;
		fs.unlinkSync = file => {
			remove(file);
			if (file.endsWith('Nyala Studio.exe')) {
				fs.writeFileSync(join(dirname(file), 'nyala-runtime.exe'), 'unknown file');
			}
		};
	`);
	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stderr, /Managed file changed/);
	const retired = readdirSync(f.root).find(name => name.includes('.retired-'));
	assert(retired);
	assert.equal(readFileSync(join(f.root, retired, 'nyala-runtime.exe'), 'utf8'), 'unknown file');
	verifyInstalled(f.app, f.next);
});
