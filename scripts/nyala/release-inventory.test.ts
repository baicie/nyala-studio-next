/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { test } from 'node:test';
import { createPackage } from 'asar';
import { classifyFindings } from './release-audit.ts';
import { checkDesktopPolicy, checkModuleVersions, desktopComponents, makeBill, runtimeComponents } from './release-inventory.ts';

async function writeArchive(root: string): Promise<void> {
	// The pinned asar library resolves with out.end() while the final write
	// can still be pending on Windows. Its declaration incorrectly says void.
	const output: unknown = await createPackage(join(root, 'archive'), join(root, 'node_modules.asar'));
	assert(output instanceof Writable);
	await finished(output, { cleanup: true });
}

test('the runtime inventory excludes local paths, deduplicates repeated crates and preserves separate versions', () => {
	const tree = [
		'nyala-runtime v1.0.0-rc.5 (/private/checkout/repo)|MIT',
		'fixture v1.0.0|MIT OR Apache-2.0',
		'fixture v1.0.0|MIT OR Apache-2.0 (*)',
		'fixture v1.1.0|'
	].join('\r\n');
	const components = runtimeComponents(tree);
	assert.equal(components.length, 3);
	assert.doesNotMatch(JSON.stringify(components), /checkout/);
	assert.equal(components[1].license, 'MIT OR Apache-2.0');
	assert.equal(components[2].license, undefined);
	const bill = makeBill(components, '1.0.0-rc.5', 'abc', 'test');
	assert.equal(bill.bomFormat, 'CycloneDX');
	assert.equal(bill.components[2].purl, 'pkg:cargo/fixture@1.1.0');
	assert.equal(bill.components[2].licenses, undefined);
	assert.equal(bill.metadata.component.version, '1.0.0-rc.5');
	assert.throws(() => runtimeComponents('fixture v1|MIT'));
	assert.throws(() => runtimeComponents('nyala-runtime v1.2.3|MIT\nbad data'));
});

test('desktop inventory includes nested module roots, extension dependencies and missing licenses without counting subpaths', async t => {
	const root = mkdtempSync(join(tmpdir(), 'nyala-inventory-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	function manifest(folder: string, name: string, extra: object = {}) {
		const file = join(root, folder, 'package.json');
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify({ name, version: '1.0.0', ...extra }));
	}
	manifest('archive/@one/foo', '@one/foo', { license: 'MIT' });
	manifest('archive/@one/foo/node_modules/other', 'other');
	manifest('archive/@one/foo/scripts', 'internal');
	manifest('node_modules/@one/foo', '@one/foo', { license: 'MIT' });
	manifest('extensions/demo', 'demo', { publisher: 'example', license: 'MIT' });
	manifest('extensions/demo/node_modules/bundled', 'bundled');
	manifest('extensions/node_modules/tool', 'tool');
	await writeArchive(root);
	const items = desktopComponents(root);
	assert.deepEqual(items.map(c => c.name).sort(), ['@one/foo', 'bundled', 'example.demo', 'other', 'tool']);
	assert.equal(items.find(c => c.name === '@one/foo')?.purl, 'pkg:npm/%40one/foo@1.0.0');
	assert.equal(items.find(c => c.name === 'other')?.license, undefined);
	const lock = ['---', 'packages:', ...items.filter(item => item.origin === 'npm').map(item => `  '${item.name}@1.0.0': {}`)].join('\n');
	checkModuleVersions(items, lock);
	assert.throws(() => checkModuleVersions(items, lock.replace('other@1.0.0', 'other@1.0.1')), /other@1\.0\.0/);
	manifest('node_modules/@one/foo', '@one/foo', { license: 'ISC' });
	assert.throws(() => desktopComponents(root), /Conflicting/);
});

test('a development dependency listed in the lock can still fail the installed package policy', () => {
	const pkg = (name: string, version: string) => ({ origin: 'npm' as const, name, version, purl: 'pkg:npm/' + name + '@' + version });
	const expected = [pkg('tar', '8.1.12'), pkg('zod', '4.6.7')];
	checkDesktopPolicy(expected);
	for (const extra of [pkg('tar', '7.5.24'), pkg('zod', '3.25.76'), pkg('@vscode/copilot-api', '0.5.2')]) {
		const items = [...expected, extra];
		checkModuleVersions(items, ['packages:', ...items.map(item => `  '${item.name}@${item.version}': {}`)].join('\n'));
		assert.throws(() => checkDesktopPolicy(items), /Unexpected desktop|Copilot API/);
	}
});

test('license fallback requires the reviewed file, module and version in the actual package', async t => {
	const root = mkdtempSync(join(tmpdir(), 'nyala-licenses-'));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const license = readFileSync('node_modules/ssh2/LICENSE', 'utf8');
	for (const [folder, name, version] of [['archive', 'ssh2', '1.17.0'], ['node_modules', 'buildcheck', '0.0.7'], ['archive', 'other', '0.0.7']]) {
		const path = join(root, folder, name);
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version }));
		writeFileSync(join(path, 'LICENSE'), license.replace(/\r?\n/g, '\r\n'));
	}
	mkdirSync(join(root, 'extensions'));
	await writeArchive(root);
	const items = desktopComponents(root);
	assert.equal(items.find(c => c.name === 'ssh2')?.license, 'MIT');
	assert.equal(items.find(c => c.name === 'buildcheck')?.license, 'MIT');
	assert.equal(items.find(c => c.name === 'other')?.license, undefined);
	writeFileSync(join(root, 'node_modules/buildcheck/LICENSE'), 'changed');
	assert.throws(() => desktopComponents(root), /Review LICENSE/);
});

test('advisory matches require exact versions and preserve the distinction between an extension bundle and an installed package', () => {
	const items = [{ origin: 'npm', name: 'example', version: '1.0.0' }];
	const report = (versions: string[]) => ({
		metadata: { vulnerabilities: { high: 1 } },
		advisories: {
			'1': {
				module_name: 'example', severity: 'high',
				findings: versions.map((version, i) => ({ version, paths: [['.>example', 'extensions__demo>example', 'test__smoke>example', '.>tool>example'][i]] }))
			}
		}
	});
	const all = report(['1.0.0', '1.0.1', '1.0.2', '1.0.3']);
	const production = report(['1.0.0', '1.0.1', '1.0.2']);
	assert.deepEqual(classifyFindings(items, ['demo'], all, production).map(row => row.scope), ['manifest', 'bundle-review', 'workspace', 'development']);
	assert.throws(() => classifyFindings(items, [], production, all), /inconsistent/);
	assert.throws(() => classifyFindings(items, [], { ...all, advisories: {} }, production), /incomplete/);
});
