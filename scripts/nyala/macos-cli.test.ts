/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseOptions, readReceipt } from './install-macos.ts';

test('install defaults are compatible and no-open only affects launching', () => {
	assert.deepEqual(parseOptions([]), { operation: 'install', open: true });
	assert.deepEqual(parseOptions(['--no-open']), { operation: 'install', open: false });
	for (const operation of ['install-only', 'rollback']) {
		assert.deepEqual(parseOptions(['--' + operation, '--no-open']), { operation, open: false });
	}
	assert.equal(parseOptions(['--uninstall', '--confirm']).operation, 'uninstall');
});

test('reject ambiguous operations, implicit removal and paths or test overrides', () => {
	for (const args of [
		['--uninstall'], ['--confirm'], ['--rollback', '--confirm'], ['--recover', '--uninstall', '--confirm'],
		['--status', '--no-open'], ['--install-only', '--build-only'], ['--skip-smoke'], ['--root', '/tmp'], ['/tmp/file.app']
	]) {
		assert.throws(() => parseOptions(args));
	}
});

test('reuse requires a bounded receipt with a matching commit and complete identity', t => {
	const root = mkdtempSync(join(tmpdir(), 'nyala-receipt-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, 'build.json');
	const sha = 'f'.repeat(40);
	const bundle = { commit: sha, version: '0.0.1-dev.0', codeHash: 'a'.repeat(40), runtimeSha256: 'b'.repeat(64) };
	assert.throws(() => readReceipt(path, sha));
	for (const invalid of ['x'.repeat(4097), '{}', JSON.stringify({ schemaVersion: 2, bundle }),
		JSON.stringify({ schemaVersion: 1, bundle: { ...bundle, runtimeSha256: '' } })]) {
		writeFileSync(path, invalid);
		assert.throws(() => readReceipt(path, sha));
	}
	writeFileSync(path, JSON.stringify({ schemaVersion: 1, bundle }));
	assert.throws(() => readReceipt(path, '1'.repeat(40)));
	assert.deepEqual(readReceipt(path, sha), bundle);
	const alias = join(root, 'alias');
	symlinkSync(path, alias);
	assert.throws(() => readReceipt(alias, sha));
});
