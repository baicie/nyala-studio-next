/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import product from '../../product.json' with { type: 'json' };

const files = [
	'Nyala Studio.exe', 'nyala-runtime.exe',
	'resources/app/product.json', 'resources/app/package.json',
	'resources/app/out/main.js', 'resources/app/out/vs/workbench/workbench.desktop.main.js',
	'resources/app/extensions/nyala-postgresql/package.json', 'resources/app/extensions/nyala-mysql/package.json'
];

export interface WindowsBundle {
	readonly commit: string;
	readonly version: string;
	readonly hashes: Record<string, string>;
	readonly payloadSha256: string;
}

function fileInfo(file: string) {
	const stat = lstatSync(file);
	assert(stat.isFile() && stat.size > 0, 'Missing file or unexpected link: ' + file);
	return stat;
}

export function sha256(file: string): string {
	fileInfo(file);
	return hashFile(file, Buffer.alloc(1024 * 1024));
}

function hashFile(file: string, buffer: Buffer): string {
	const hash = createHash('sha256');
	const fd = openSync(file, 'r');
	try {
		for (; ;) {
			const size = readSync(fd, buffer);
			if (!size) {
				return hash.digest('hex');
			}
			hash.update(buffer.subarray(0, size));
		}
	} finally {
		closeSync(fd);
	}
}

/** Recheck individual files just before removing them from an isolated installation. */
export function verifyManagedFile(file: string, expected: string, buffer: Buffer): void {
	const stat = lstatSync(file);
	assert(stat.isFile() && stat.nlink === 1 && hashFile(file, buffer) === expected, 'Managed file changed: ' + file);
}

/** Matches [Files] in nyala-studio.iss. Inno generates its own uninstall files. */
export function inspectTree(app: string, source = false) {
	const directories: string[] = [];
	const payload = new Map<string, string>();
	const uninstall = new Map<string, string>();
	const buffer = Buffer.alloc(1024 * 1024);
	function visit(relative: string): void {
		const path = join(app, relative);
		const stat = lstatSync(path);
		if (stat.isDirectory()) {
			if (relative) {
				directories.push(relative);
			}
			for (const name of readdirSync(path).sort()) {
				visit(relative ? relative + '/' + name : name);
			}
		} else {
			assert(stat.isFile() && stat.nlink === 1, 'Unexpected link or non-file: ' + path);
			if (/^(bin\/copilot-shim|tools|appx|data)\//i.test(relative)) {
				assert(source, 'Unexpected excluded file in installation: ' + relative);
				return;
			}
			const generated = /^unins000\.(exe|dat)$/i.test(relative);
			assert(!generated || (!source && stat.size > 0), 'Unexpected uninstall file: ' + path);
			(generated ? uninstall : payload).set(relative, hashFile(path, buffer));
		}
	}
	assert(lstatSync(app).isDirectory(), 'Unsafe application directory');
	visit('');
	const payloadSha256 = createHash('sha256').update(JSON.stringify([...payload])).digest('hex');
	return { directories, payload, uninstall, payloadSha256 };
}

function checkExecutable(path: string): void {
	const stat = fileInfo(path);
	const fd = openSync(path, 'r');
	try {
		const header = Buffer.alloc(64);
		assert(readSync(fd, header, 0, 64, 0) === 64 && header.readUInt16LE() === 0x5a4d, 'Missing MZ header');
		const offset = header.readUInt32LE(60);
		assert(offset >= 64 && offset + 26 <= stat.size && readSync(fd, header, 0, 26, offset) === 26, 'Invalid PE offset');
		assert(header.readUInt32LE() === 0x4550 && header.readUInt16LE(4) === 0x8664 &&
			(header.readUInt16LE(22) & 0x2002) === 2 && header.readUInt16LE(24) === 0x20b, 'Expected x64 PE executable: ' + path);
	} finally {
		closeSync(fd);
	}
}

function metadata(path: string) {
	assert(fileInfo(path).size < 2 * 1024 * 1024, 'Oversized package metadata');
	return JSON.parse(readFileSync(path, 'utf8'));
}

export function describePackage(app: string, commit: string, tree = inspectTree(app)): WindowsBundle {
	assert.match(commit, /^[0-9a-f]{40}$/);
	assert(lstatSync(app).isDirectory(), 'Unsafe application directory');
	assert(!lstatSync(join(app, 'data'), { throwIfNoEntry: false }), 'Portable data overrides profile isolation');
	const hashes: Record<string, string> = {};
	for (const relative of files) {
		const path = join(app, relative);
		for (let parent = dirname(path); parent !== app; parent = dirname(parent)) {
			assert(dirname(parent) !== parent && lstatSync(parent).isDirectory(), 'Unexpected package path or junction');
		}
		if (relative.endsWith('.exe')) {
			checkExecutable(path);
		} else {
			fileInfo(path);
		}
		const digest = tree.payload.get(relative);
		assert(digest, 'Missing Windows package file: ' + relative);
		hashes[relative] = digest;
	}
	const manifest = metadata(join(app, 'resources/app/product.json'));
	const pkg = metadata(join(app, 'resources/app/package.json'));
	for (const key of ['nameShort', 'nameLong', 'applicationName', 'dataFolderName', 'extensionApiVersion', 'win32DirName', 'win32MutexName', 'win32AppUserModelId', 'win32x64UserAppId'] as const) {
		assert.equal(manifest[key], product[key], 'Unexpected product field: ' + key);
	}
	assert(manifest.target === 'user' && !manifest.win32VersionedUpdate && !manifest.portable && manifest.commit === commit, 'Unexpected build or installation target');
	assert(pkg.name === 'Nyala Studio' && pkg.main === './out/main.js' && pkg.version === manifest.version &&
		typeof pkg.version === 'string' && /^\d+\.\d+\.\d+([-+][a-z0-9.+-]+)?$/i.test(pkg.version), 'Unexpected Windows package version');
	return { version: pkg.version, commit, hashes, payloadSha256: tree.payloadSha256 };
}

export function writeReceipt(path: string, setup: string, bundle: WindowsBundle): void {
	const temporary = path + '.' + process.pid;
	writeFileSync(temporary, JSON.stringify({ schemaVersion: 2, bundle, setupSha256: sha256(setup) }, null, '\t') + '\n', { flag: 'wx' });
	renameSync(temporary, path);
}

export function verifyReceipt(path: string, setup: string, commit: string): WindowsBundle {
	assert(fileInfo(path).size <= 4096, 'Oversized build receipt');
	const receipt = metadata(path);
	const bundle = receipt?.bundle;
	assert(receipt?.schemaVersion === 2 && bundle?.commit === commit && /^[0-9a-f]{40}$/.test(commit) &&
		typeof bundle.payloadSha256 === 'string' && /^[0-9a-f]{64}$/.test(bundle.payloadSha256) &&
		typeof bundle.version === 'string' && Object.keys(bundle.hashes).length === files.length &&
		files.every(key => typeof bundle.hashes[key] === 'string' && /^[0-9a-f]{64}$/.test(bundle.hashes[key])), 'Missing or stale Windows receipt');
	assert.equal(receipt.setupSha256, sha256(setup), 'Windows installer digest mismatch');
	return bundle;
}

export function verifyInstalled(app: string, expected: WindowsBundle, tree = inspectTree(app)): void {
	assert(isDeepStrictEqual(describePackage(app, expected.commit, tree), expected), 'Installed files differ from the verified Windows build');
}
