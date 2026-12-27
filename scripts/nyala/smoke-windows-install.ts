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
import product from '../../product.json' with { type: 'json' };
import { installationDirectory, installWindows } from './install-windows.ts';

assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted', 'Requires a disposable GitHub-hosted runner');
const app = installationDirectory();
const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + product.win32x64UserAppId.slice(1) + '_is1';
const registered = () => spawnSync('reg.exe', ['query', key], { stdio: 'ignore' }).status === 0;
assert(!lstatSync(app, { throwIfNoEntry: false }) && !registered(), 'Expected a clean runner with no Nyala installation');
const evidence = mkdtempSync(join(tmpdir(), 'nyala-windows-'));
installWindows(false, evidence);
const result = JSON.parse(readFileSync(join(evidence, 'result.json'), 'utf8'));
assert(result.result === 'PASS' && result.commit === process.env.GITHUB_SHA);
execFileSync(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, 'smoke-assistant-mcp.ts'), '--runtime', join(app, 'nyala-runtime.exe')], { stdio: 'inherit', timeout: 60_000 });
assert(registered(), 'Missing user uninstall registration');
const profile = join(evidence, 'user-data/User');
const settings = join(profile, 'settings.json');
const before = readFileSync(settings);
const marker = join(app, 'user-owned.txt');
writeFileSync(marker, result.commit, { flag: 'wx' });
const uninstall = join(app, 'unins000.exe');
assert(lstatSync(uninstall).isFile());
console.log('PASS  Current-user installation, registry, real SQLite and clean desktop exit');
execFileSync(uninstall, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART'], { stdio: 'inherit', timeout: 120_000 });
for (let attempt = 0; attempt < 60 && (registered() || existsSync(uninstall)); attempt++) {
	await setTimeout(500);
}
assert(!registered(), 'Uninstaller left its registration');
for (const name of ['Nyala Studio.exe', 'nyala-runtime.exe', 'resources/app/product.json', 'unins000.exe']) {
	assert(!existsSync(join(app, name)), 'Uninstaller left ' + name);
}
assert.deepEqual(readFileSync(settings), before);
assert.equal(readFileSync(marker, 'utf8'), result.commit);
console.log('PASS  Uninstall removed only managed files, preserving other files and the smoke profile');
