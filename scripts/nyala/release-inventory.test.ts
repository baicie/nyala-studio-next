/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createPackage } from 'asar';
import { classifyFindings } from './release-audit.ts';
import { checkModuleVersions, desktopComponents, makeBill, runtimeComponents } from './release-inventory.ts';

test('the runtime inventory excludes local paths, deduplicates repeated crates and preserves separate versions', () => {
	const tree = [
		'nyala-runtime v1.0.0-rc.1 (/private/checkout/repo)|MIT',
		'fixture v1.0.0|MIT OR Apache-2.0',
		'fixture v1.0.0|MIT OR Apache-2.0 (*)',
		'fixture v1.1.0|'
	].join('\r\n');
	const components = runtimeComponents(tree);
	assert.equal(components.length, 3);
	assert.doesNotMatch(JSON.stringify(components), /checkout/);
	assert.equal(components[1].license, 'MIT OR Apache-2.0');
	assert.equal(components[2].license, undefined);
	const bill = makeBill(components, '1.0.0-rc.1', 'abc', 'test');
	assert.equal(bill.bomFormat, 'CycloneDX');
	assert.equal(bill.components[2].purl, 'pkg:cargo/fixture@1.1.0');
	assert.equal(bill.components[2].licenses, undefined);
	assert.equal(bill.metadata.component.version, '1.0.0-rc.1');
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
	await createPackage(join(root, 'archive'), join(root, 'node_modules.asar'));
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
