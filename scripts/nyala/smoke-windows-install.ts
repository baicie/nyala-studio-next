/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


// Run only in a new GitHub-hosted VM. Never uninstall an existing user's application.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import product from '../../product.json' with { type: 'json' };
import { installationDirectory, installWindows, replaceWindows } from './install-windows.ts';
import { inspectTree, sha256 } from './windows-package.ts';

assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted', 'Requires a disposable GitHub-hosted runner');
const { values } = parseArgs({ options: { inventory: { type: 'string' } } });
const app = installationDirectory();
const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + product.win32x64UserAppId.slice(1) + '_is1';
const registered = () => spawnSync('reg.exe', ['query', key], { stdio: 'ignore' }).status === 0;
assert(!lstatSync(app, { throwIfNoEntry: false }) && !registered(), 'Expected a clean runner with no Nyala installation');
const evidence = mkdtempSync(join(tmpdir(), 'nyala-windows-'));
await installWindows(false, evidence);
const result = JSON.parse(readFileSync(join(evidence, 'result.json'), 'utf8'));
assert(result.result === 'PASS' && result.commit === process.env.GITHUB_SHA);
execFileSync(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, 'smoke-sqlite.ts'), '--app', app,
	'--catalog-only', '--evidence', join(evidence, 'workbench')], { stdio: 'inherit', timeout: 240_000 });
execFileSync(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, 'smoke-assistant-mcp.ts'), '--runtime', join(app, 'nyala-runtime.exe')], { stdio: 'inherit', timeout: 60_000 });
assert(registered(), 'Missing user uninstall registration');
const profile = join(evidence, 'user-data/User');
const settings = join(profile, 'settings.json');
const before = readFileSync(settings);
const uninstall = join(app, 'unins000.exe');
const uninstallHash = sha256(uninstall);
const directoryId = () => lstatSync(app, { bigint: true }).ino;
const original = directoryId();
await assert.rejects(replaceWindows(() => {
	assert.notEqual(directoryId(), original);
	throw new Error('Injected candidate validation failure');
}), /Injected candidate validation failure/);
assert.equal(directoryId(), original);
assert(registered());
assert.deepEqual(readFileSync(settings), before);
console.log('PASS  Injected post-switch failure restored the original directory and profile');
execFileSync(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, 'install-windows.ts'), '--replace', '--no-open'], { stdio: 'inherit' });
assert.notEqual(directoryId(), original);
assert(registered());
assert.equal(sha256(uninstall), uninstallHash);
assert.deepEqual(readFileSync(settings), before);
console.log('PASS  Same-build replacement retry, SQLite query and original uninstall registration');
if (values.inventory) {
	execFileSync(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, 'release-inventory.ts'), '--app', app,
		'--out', values.inventory], { stdio: 'inherit' });
}
const marker = join(app, 'user-owned.txt');
writeFileSync(marker, result.commit, { flag: 'wx' });
await assert.rejects(replaceWindows(), /user files/);
assert.equal(readFileSync(marker, 'utf8'), result.commit);
assert.equal(sha256(uninstall), uninstallHash);
console.log('PASS  Current-user installation, registry, real SQLite and clean desktop exit');
execFileSync(uninstall, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { stdio: 'inherit', timeout: 120_000 });
for (let attempt = 0; attempt < 60 && (registered() || existsSync(uninstall) || existsSync(join(app, 'unins000.dat'))); attempt++) {
	await setTimeout(500);
}
assert(!registered(), 'Uninstaller left its registration');
const remaining = inspectTree(app);
assert.equal(remaining.uninstall.size, 0, 'Uninstaller left its executable or data file');
assert.deepStrictEqual([...remaining.payload.keys()], ['user-owned.txt'], 'Uninstaller left managed files or removed user files');
assert.deepEqual(readFileSync(settings), before);
assert.equal(readFileSync(marker, 'utf8'), result.commit);
console.log('PASS  Uninstall removed only managed files, preserving other files and the smoke profile');
