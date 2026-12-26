/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { checkWorkbench, packagedSmokeApp } from './smoke-sql.ts';

test('Windows smoke requires the installed desktop, its own runtime and an isolated profile', t => {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'Nyala Studio ')));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const executable = join(root, 'Nyala Studio.exe');
	const app = join(root, 'resources', 'app');
	const workbench = join(app, 'out', 'vs', 'code', 'electron-browser', 'workbench', 'workbench.html');
	const product = join(app, 'product.json');
	const commit = 'a'.repeat(40);
	mkdirSync(dirname(workbench), { recursive: true });
	writeFileSync(workbench, '');
	writeFileSync(executable, '');
	writeFileSync(product, JSON.stringify({ nameShort: 'Nyala Studio', applicationName: 'nyala-studio', commit }));
	const inspect = () => packagedSmokeApp(root, 'win32');
	assert.throws(inspect, /nyala-runtime.exe/);
	writeFileSync(join(root, 'nyala-runtime.exe'), '');
	assert.deepEqual(inspect(), { executable, workbench, commit });
	writeFileSync(product, JSON.stringify({ nameShort: 'Other', applicationName: 'other', commit }));
	assert.throws(inspect, /identity/);
	mkdirSync(join(root, 'data'));
	assert.throws(inspect, /portable/);
});

test('verify the actual file loaded by Electron, including Windows drive letters and spaces', () => {
	const path = 'C:\\Users\\user name\\Nyala Studio\\workbench.html';
	const url = 'vscode-file://vscode-app/c%3A/Users/user%20name/Nyala%20Studio/workbench.html';
	checkWorkbench(url, path, true);
	assert.throws(() => checkWorkbench(url.replace('c%3A', 'd:'), path, true));
	assert.throws(() => checkWorkbench(url.replace('vscode-file:', 'https:'), path, true));
	checkWorkbench('vscode-file://vscode-app/Applications/Nyala%20Studio.app/workbench.html', '/Applications/Nyala Studio.app/workbench.html', false);
});
