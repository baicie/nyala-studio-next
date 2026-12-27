/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import product from '../../product.json' with { type: 'json' };
import { checkPackageOutput } from './package-output.ts';
import { describePackage, verifyInstalled, verifyReceipt, writeReceipt } from './windows-package.ts';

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
	return join(local, 'Programs', 'Nyala Studio');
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
	const bundle = describePackage(packageRoot, commit);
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

export function installWindows(open: boolean, evidence?: string): void {
	const app = installationDirectory();
	const commit = head();
	const expected = verifyReceipt(receipt, setup, commit);
	const programs = resolve(app, '..');
	const parent = lstatSync(programs, { throwIfNoEntry: false });
	const target = lstatSync(app, { throwIfNoEntry: false });
	assert(!parent || parent.isDirectory(), 'Unexpected Programs junction or file');
	assert(!target || (target.isDirectory() && !readdirSync(app).length), 'Destination occupied. Uninstall the previous preview and preserve remaining files first.');
	run(setup, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-', '/NOCLOSEAPPLICATIONS', '/NORESTARTAPPLICATIONS']);
	verifyInstalled(app, expected);
	console.log('PASS  Installed Windows x64 product, runtime and Workbench match', commit);
	run(process.execPath, ['--experimental-strip-types', 'scripts/nyala/smoke-sqlite.ts', '--app', app,
		...(evidence ? ['--evidence', evidence, '--transactions', '--history', '--large-catalog', '--running-close', '--assistant'] : [])]);
	verifyInstalled(app, expected);
	if (open) {
		const child = spawn(join(app, 'Nyala Studio.exe'), [], { cwd: app, stdio: 'ignore', detached: true });
		child.unref();
	}
}

function main(): void {
	const { values } = parseArgs({
		options: {
			'build-only': { type: 'boolean' }, 'install-only': { type: 'boolean' }, 'no-open': { type: 'boolean' }, help: { type: 'boolean' }
		}
	});
	if (values.help) {
		console.log('Usage: node --experimental-strip-types scripts/nyala/install-windows.ts [--build-only | --install-only] [--no-open]');
		return;
	}
	assert(!(values['build-only'] && (values['install-only'] || values['no-open'])), 'Conflicting installation options.');
	installationDirectory();
	for (const path of [build, output, join(root, 'out-vscode-min')]) {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		assert(!stat || stat.isDirectory(), 'Unsafe build directory: ' + path);
	}
	if (!values['install-only']) {
		mkdirSync(output, { recursive: true });
		packageWindows(head());
	}
	if (!values['build-only']) {
		installWindows(!values['no-open']);
	}
}

if (import.meta.main) {
	main();
}
