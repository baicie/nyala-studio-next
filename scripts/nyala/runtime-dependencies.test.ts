/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import * as tar from 'tar';
import { getProductionDependencies } from '../../build/lib/dependencies.ts';
import { untar } from '../../build/lib/util.ts';

const root = resolve(import.meta.dirname, '../..');

function tempDir(t: TestContext) {
	const folder = mkdtempSync(join(tmpdir(), 'nyala dependencies '));
	t.after(() => rmSync(folder, { recursive: true, force: true }));
	return folder;
}

test('the desktop production layout excludes Copilot API and uses the reviewed tar and Zod versions', () => {
	const packages = getProductionDependencies(root).map(({ source }) => JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')));
	const versions = (name: string) => new Set(packages.filter(pkg => pkg.name === name).map(pkg => pkg.version));
	assert.deepEqual(versions('tar'), new Set(['8.1.12']));
	assert.deepEqual(versions('zod'), new Set(['4.6.7']));
	assert.equal(versions('@vscode/copilot-api').size, 0);
	assert.ok(import.meta.resolve('@vscode/copilot-api'), 'upstream tests still need the development dependency');
});

test('the native sqlite3 build extracts its bundled source archive synchronously', t => {
	const dir = join(root, 'node_modules/@vscode/sqlite3/deps');
	const archive = readdirSync(dir).find(file => /^sqlite-autoconf-\d+\.tar\.gz$/.test(file));
	assert.ok(archive);
	const output = tempDir(t);
	execFileSync(process.execPath, [join(dir, 'extract.js'), join(dir, archive), output]);
	assert.ok(statSync(join(output, archive.slice(0, -'.tar.gz'.length), 'sqlite3.c')).size > 0);
});

test('the sandbox CLI configuration schema parses command rules and rejects invalid domains and paths', async () => {
	const configModule = new URL('./sandbox/sandbox-config.js', import.meta.resolve('@vscode/sandbox-runtime'));
	const { SandboxRuntimeConfigSchema } = await import(configModule.href);
	const network = { allowedDomains: ['localhost', '*.example.org'], deniedDomains: ['private.example.org'] };
	const filesystem = { denyRead: ['.env'], allowWrite: ['project'], denyWrite: [] };
	const config = { network, filesystem, ignoreViolations: { '*': ['project'] } };
	assert.deepEqual(SandboxRuntimeConfigSchema.parse(config), config);
	for (const [input, path] of [
		[{ ...config, network: { ...network, allowedDomains: ['*'] } }, ['network', 'allowedDomains', 0]],
		[{ ...config, filesystem: { ...filesystem, allowWrite: [''] } }, ['filesystem', 'allowWrite', 0]],
		[{ ...config, ignoreViolations: { '*': [42] } }, ['ignoreViolations', '*', 0]]
	]) {
		const result = SandboxRuntimeConfigSchema.safeParse(input);
		assert.equal(result.success, false);
		assert.deepEqual(result.error.issues[0].path, path);
	}
});

test('archive streams preserve files and metadata, skip directories and report malformed input', async t => {
	const cwd = tempDir(t);
	const mtime = new Date('2026-01-01T00:00:00Z');
	mkdirSync(join(cwd, 'bin'));
	writeFileSync(join(cwd, 'bin/tool'), 'tool');
	const file = join(cwd, 'test.tgz');
	await tar.c({ cwd, file, mtime, portable: true, gzip: true }, ['bin']);
	const stream = untar();
	const entries: { path: string; contents: Buffer; stat: import('node:fs').Stats }[] = [];
	stream.on('data', entry => entries.push(entry));
	const done = once(stream, 'end');
	stream.end({ contents: readFileSync(file) });
	await done;
	assert.equal(entries.length, 1);
	assert.equal(entries[0].path, normalize('bin/tool'));
	assert.equal(entries[0].contents.toString(), 'tool');
	assert.equal(entries[0].stat.size, 4);
	assert.equal(entries[0].stat.mtime.getTime(), mtime.getTime());
	assert.ok(entries[0].stat.mode & 0o400);

	const output = tempDir(t);
	await tar.x({ cwd: output, file });
	assert.equal(readFileSync(join(output, 'bin/tool'), 'utf8'), 'tool');

	const invalid = untar();
	const failure = once(invalid, 'error');
	invalid.end({ contents: Buffer.from('invalid') });
	assert.ok((await failure)[0] instanceof Error);
});
