/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import product from '../../product.json' with { type: 'json' };
import { checkPackageOutput } from './package-output.ts';
import { describePackage, inspectTree, verifyInstalled, verifyReceipt, writeReceipt } from './windows-package.ts';
import { WindowsReplacement } from './windows-replace.ts';

const root = resolve(import.meta.dirname, '../..');
const build = join(root, '.build');
const output = join(build, 'nyala-win32-x64');
const packageRoot = resolve(root, '../VSCode-win32-x64');
const setup = join(output, 'NyalaStudioSetup-x64.exe');
const receipt = join(output, 'receipt.json');

function run(program: string, args: string[]): void {
	execFileSync(program, args, { cwd: root, stdio: 'inherit' });
}

function head(): string {
	const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
	assert.match(commit, /^[a-f0-9]{40}$/);
	return commit;
}

export function installationDirectory(): string {
	assert(process.platform === 'win32' && process.arch === 'x64', 'Requires Windows and x64 Node.js.');
	const local = process.env.LOCALAPPDATA;
	assert(local && isAbsolute(local) && /^[A-Z]:\\/i.test(local), 'Expected local user application data.');
	assert.equal(realpathSync.native(local).toLowerCase(), resolve(local).toLowerCase(), 'Unexpected local application data link');
	return join(local, 'Programs', 'Nyala Studio');
}

/** Windows releases the exclusive named pipe on exit, including a crash. No data is exchanged. */
export async function withInstallationLock(pipe: string, run: () => void): Promise<void> {
	const lock = createServer(socket => socket.destroy());
	lock.listen({ path: pipe, exclusive: true });
	await once(lock, 'listening');
	try {
		run();
	} finally {
		lock.close();
		await once(lock, 'close');
	}
}

function lockName(app: string): string {
	return '\\\\.\\pipe\\nyala-install-' + createHash('sha256').update(app.toLowerCase()).digest('hex');
}

function replacement(app: string): WindowsReplacement {
	return new WindowsReplacement(app, join(build, 'nyala-windows-install.json'), () => {
		run('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command',
			`if (Get-Process -ErrorAction Stop | Where-Object { $_.ProcessName -in 'Nyala Studio','nyala-runtime' }) { throw 'Quit Nyala Studio before replacing or restoring it.' }`]);
	});
}

function packageWindows(commit: string): void {
	checkPackageOutput(packageRoot);
	rmSync(receipt, { force: true });
	run('pwsh.exe', ['-NoProfile', '-NonInteractive', '-File', join(import.meta.dirname, 'package-windows.ps1'), commit]);
	const manifestPath = join(packageRoot, 'resources/app/product.json');
	const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
	assert.equal(manifest.commit, commit);
	// The Workbench creates its Windows mutex for user/system installations.
	manifest.target = 'user';
	writeFileSync(manifestPath, JSON.stringify(manifest, null, '\t'));
	copyFileSync(join(root, 'rust/target/release/nyala-runtime.exe'), join(packageRoot, 'nyala-runtime.exe'));
	run(join(root, 'node_modules/rcedit/bin/rcedit.exe'), [join(packageRoot, 'Nyala Studio.exe'), '--set-version-string', 'CompanyName', 'Nyala Studio']);
	const bundle = describePackage(packageRoot, commit, inspectTree(packageRoot, true));
	rmSync(setup, { force: true });
	run(join(root, 'node_modules/innosetup/bin/ISCC.exe'), [
		'/Qp', '/O' + output, '/DSourceRoot=' + packageRoot, '/DVersion=' + bundle.version,
		'/DUserAppId=' + product.win32x64UserAppId, '/DMutex=' + product.win32MutexName,
		'/DModelId=' + product.win32AppUserModelId, join(root, 'build', 'win32', 'nyala-studio.iss')
	]);
	assert.equal(head(), commit, 'Source commit changed while packaging.');
	writeReceipt(receipt, setup, bundle);
	console.log('PASS  Built Windows x64 user setup', setup, commit);
}

function smokeWindows(app: string, evidence?: string): void {
	run(process.execPath, ['--experimental-strip-types', 'scripts/nyala/smoke-sqlite.ts', '--app', app,
		...(evidence ? ['--evidence', evidence, '--transactions', '--history', '--large-catalog', '--running-close', '--assistant'] : [])]);
}

function openWindows(app: string): void {
	const child = spawn(join(app, 'Nyala Studio.exe'), [], { cwd: app, stdio: 'ignore', detached: true });
	child.unref();
}

export async function replaceWindows(smoke?: () => void): Promise<void> {
	const app = installationDirectory();
	await withInstallationLock(lockName(app), () => {
		const expected = verifyReceipt(receipt, setup, head());
		replacement(app).replace(packageRoot, expected, smoke ?? (() => smokeWindows(app)));
		console.log('PASS  Offline replacement and SQLite verification', expected.commit);
	});
}

export async function installWindows(open: boolean, evidence?: string): Promise<void> {
	const app = installationDirectory();
	await withInstallationLock(lockName(app), () => installFresh(app, open, evidence));
}

function installFresh(app: string, open: boolean, evidence?: string): void {
	const commit = head();
	const expected = verifyReceipt(receipt, setup, commit);
	const programs = resolve(app, '..');
	const parent = lstatSync(programs, { throwIfNoEntry: false });
	const target = lstatSync(app, { throwIfNoEntry: false });
	assert(!parent || parent.isDirectory(), 'Unexpected Programs junction or file');
	assert(!target || (target.isDirectory() && !readdirSync(app).length), 'Destination occupied. Uninstall the previous preview and preserve remaining files first.');
	const installer = replacement(app);
	installer.checkFresh();
	run(setup, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', '/NOCLOSEAPPLICATIONS', '/NORESTARTAPPLICATIONS']);
	installer.record(expected);
	console.log('PASS  Installed Windows x64 product, runtime and Workbench match', commit);
	smokeWindows(app, evidence);
	verifyInstalled(app, expected);
	if (open) {
		openWindows(app);
	}
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			'build-only': { type: 'boolean' }, 'install-only': { type: 'boolean' }, replace: { type: 'boolean' },
			recover: { type: 'boolean' }, 'no-open': { type: 'boolean' }, help: { type: 'boolean' }
		}
	});
	if (values.help) {
		console.log('Usage: node --experimental-strip-types scripts/nyala/install-windows.ts [--build-only | --install-only | --replace | --recover] [--no-open]');
		return;
	}
	assert([values['build-only'], values['install-only'], values.replace, values.recover].filter(Boolean).length <= 1 &&
		!((values['build-only'] || values.recover) && values['no-open']), 'Conflicting installation options.');
	const app = installationDirectory();
	for (const path of [build, output, join(root, 'out-vscode-min')]) {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		assert(!stat || stat.isDirectory(), 'Unsafe build directory: ' + path);
	}
	if (values.recover) {
		await withInstallationLock(lockName(app), () => replacement(app).recover());
		console.log('PASS  Verified Windows installation after recovery');
		return;
	}
	if (values.replace) {
		await replaceWindows();
		if (!values['no-open']) {
			openWindows(app);
		}
		return;
	}
	if (!values['install-only']) {
		mkdirSync(output, { recursive: true });
		packageWindows(head());
	}
	if (!values['build-only']) {
		await installWindows(!values['no-open']);
	}
}

if (import.meta.main) {
	await main();
}
