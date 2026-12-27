/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkPackageOutput } from './package-output.ts';
import { describePackage, verifyReceipt, verifyInstalled, writeReceipt } from './windows-package.ts';

const commit = 'a'.repeat(40);
const version = '0.0.1-dev.0';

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
