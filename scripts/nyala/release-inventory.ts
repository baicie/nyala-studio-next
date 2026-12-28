/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Run on a trusted, verified native build, with the same checkout and Rust cache used to build it.
// The package manager's production set also includes tools and workspaces absent from the desktop.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { extractFile, listPackage, statFile } from 'asar';
import { loadAll } from 'js-yaml';
import { inspectBundle } from './macos-bundle.ts';
import { describePackage, sha256 } from './windows-package.ts';

interface Component {
	name: string;
	version: string;
	origin: 'extension' | 'npm' | 'cargo' | 'electron';
	license?: string;
	purl?: string;
}

function component(origin: Component['origin'], name: string, version: string, license: unknown): Component {
	assert(typeof name === 'string' && name && typeof version === 'string' && version, 'Incomplete component metadata');
	const purl = origin === 'npm' || origin === 'cargo'
		? 'pkg:' + origin + '/' + name.split('/').map(encodeURIComponent).join('/') + '@' + encodeURIComponent(version)
		: undefined;
	return { origin, name, version, license: typeof license === 'string' && license.trim() ? license.trim() : undefined, purl };
}

function distinct(items: Component[]): Component[] {
	const seen = new Map<string, Component>();
	for (const item of items) {
		const key = item.origin + ':' + item.name + '@' + item.version;
		const previous = seen.get(key);
		assert(!previous || previous.license === item.license, 'Conflicting licenses for ' + key);
		seen.set(key, item);
	}
	return Array.from(seen.values());
}

/** Cargo prints a local checkout path on the root, and a repeat marker on shared dependencies. */
export function runtimeComponents(tree: string): Component[] {
	return distinct(tree.trim().split(/\r?\n/).map((line, index) => {
		const match = /^([\w-]+) v([\w.+-]+)(?: \(.+\))?\|(.*)$/.exec(line);
		assert(match && (index !== 0 || match[1] === 'nyala-runtime'), 'Unexpected runtime dependency tree');
		return component('cargo', match[1], match[2], match[3].replace(/ \(\*\)$/, ''));
	}));
}

function manifest(file: string) {
	const stat = lstatSync(file);
	assert(stat.isFile() && stat.size <= 2 * 1024 * 1024, 'Unexpected package manifest');
	return JSON.parse(readFileSync(file, 'utf8'));
}

/** Reject stale node_modules packaged under the new build's commit. */
export function checkModuleVersions(items: Component[], lock: string): void {
	// pnpm 12 stores its own package manager resolution in the first YAML document.
	const workspace = loadAll(lock).at(-1) as { packages: Record<string, unknown> };
	for (const item of items) {
		if (item.origin === 'npm') {
			const key = item.name + '@' + item.version;
			assert(Object.hasOwn(workspace.packages, key), 'Package missing from the workspace lock: ' + key);
		}
	}
}

// The workspace lock still contains other versions for development tools.
// Check the final installed manifests separately from lockfile membership.
export function checkDesktopPolicy(items: Component[]): void {
	const versions = (name: string) => new Set(items.filter(item => item.origin === 'npm' && item.name === name).map(item => item.version));
	assert.deepEqual(versions('tar'), new Set(['8.1.12']), 'Unexpected desktop tar version');
	assert.deepEqual(versions('zod'), new Set(['4.6.7']), 'Unexpected desktop zod version');
	assert.equal(versions('@vscode/copilot-api').size, 0, 'Copilot API must not ship with Nyala');
}

// These two manifests omit the SPDX field. Only accept the exact reviewed
// Brian White MIT notice shipped alongside the corresponding package.
function npmComponent(pkg: { name: string; version: string; license?: string }, notice: () => string): Component {
	const id = pkg.name + '@' + pkg.version;
	if (!pkg.license && (id === 'ssh2@1.17.0' || id === 'buildcheck@0.0.7')) {
		const digest = createHash('sha256').update(notice().replaceAll('\r\n', '\n')).digest('hex');
		assert.equal(digest, 'd06b5d27bbbbe22c36b1fd88406b1208876e2d37d795f5b8eaed951a459a3111', 'Review LICENSE for ' + id);
		return component('npm', pkg.name, pkg.version, 'MIT');
	}
	return component('npm', pkg.name, pkg.version, pkg.license);
}

export function desktopComponents(resources: string): Component[] {
	const archive = join(resources, 'node_modules.asar');
	assert(lstatSync(archive).isFile(), 'Expected a packaged dependency archive');
	const items: Component[] = [];
	// Package exports often contain their own package.json. Only include module roots.
	const moduleRoot = /^(?:(?:@[\w.-]+\/)?[\w.-]+\/node_modules\/)*(?:@[\w.-]+\/)?[\w.-]+\/package\.json$/;
	for (const path of listPackage(archive)) {
		const file = path.slice(1);
		if (!moduleRoot.test(file.replaceAll('\\', '/'))) {
			continue;
		}
		assert(!file.split(/[\\/]/).some(part => part === '..' || part === '.'), 'Unexpected archive path');
		const stat = statFile(archive, file, false) as { size?: number };
		assert(typeof stat.size === 'number' && stat.size > 0 && stat.size <= 2 * 1024 * 1024, 'Unexpected archive manifest');
		const pkg = JSON.parse(extractFile(archive, file).toString('utf8'));
		items.push(npmComponent(pkg, () => extractFile(archive, file.slice(0, -'package.json'.length) + 'LICENSE').toString('utf8')));
	}
	assert(items.length, 'No module manifests in dependency archive');

	function addModules(folder: string): void {
		const stat = lstatSync(folder, { throwIfNoEntry: false });
		if (!stat) {
			return;
		}
		assert(stat.isDirectory(), 'Unexpected module directory');
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.name.startsWith('.')) {
				continue;
			}
			const path = join(folder, entry.name);
			if (entry.name.startsWith('@')) {
				addModules(path);
			} else {
				const pkg = manifest(join(path, 'package.json'));
				items.push(npmComponent(pkg, () => readFileSync(join(path, 'LICENSE'), 'utf8')));
				addModules(join(path, 'node_modules'));
			}
		}
	}
	addModules(join(resources, 'node_modules'));
	const extensions = join(resources, 'extensions');
	addModules(join(extensions, 'node_modules'));
	for (const entry of readdirSync(extensions, { withFileTypes: true })) {
		if (entry.isDirectory() && entry.name !== 'node_modules') {
			const folder = join(extensions, entry.name);
			const pkg = manifest(join(folder, 'package.json'));
			assert(pkg.publisher && pkg.name, 'Incomplete extension metadata');
			items.push(component('extension', pkg.publisher + '.' + pkg.name, pkg.version, pkg.license));
			addModules(join(folder, 'node_modules'));
		}
	}
	return distinct(items);
}

export function makeBill(items: Component[], version: string, commit: string, target: string) {
	return {
		bomFormat: 'CycloneDX', specVersion: '1.6', version: 1,
		metadata: {
			component: { type: 'application', name: 'Nyala Studio', version },
			properties: [{ name: 'nyala:commit', value: commit }, { name: 'nyala:target', value: target }]
		},
		components: items.map(({ origin, name, version, license, purl }) => ({
			type: origin === 'electron' ? 'framework' : 'library',
			name, version, purl,
			licenses: license ? [{ license: { name: license } }] : undefined,
			properties: [{ name: 'nyala:origin', value: origin }]
		}))
	};
}

if (import.meta.main) {
	const { values } = parseArgs({ options: { app: { type: 'string' }, out: { type: 'string' } } });
	assert(values.app && values.out, 'Usage: release-inventory.ts --app <installed directory> --out <new directory>');
	const app = resolve(values.app);
	const out = resolve(values.out);
	const cwd = resolve(import.meta.dirname, '../..');
	const windows = process.platform === 'win32';
	assert(windows || process.platform === 'darwin', 'Use the native package on Windows or macOS');
	const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
	const locks = ['pnpm-lock.yaml', 'rust/Cargo.lock'];
	execFileSync('git', ['diff', '--quiet', 'HEAD', '--', ...locks, 'rust/Cargo.toml', 'rust/crates/nyala-runtime/Cargo.toml'], { cwd });
	const { version } = windows ? describePackage(app, commit) : inspectBundle(app, commit);
	const resources = windows ? join(app, 'resources/app') : join(app, 'Contents/Resources/app');
	const runtime = windows ? join(app, 'nyala-runtime.exe') : join(app, 'Contents/MacOS/nyala-runtime');
	const target = windows ? 'x86_64-pc-windows-msvc' : 'aarch64-apple-darwin';
	const tree = execFileSync('cargo', [
		'tree', '--locked', '--offline', '--manifest-path', 'rust/Cargo.toml', '--target', target, '--package', 'nyala-runtime',
		'--prefix', 'none', '--edges', 'normal,no-proc-macro', '--format', '{p}|{l}'
	], { cwd, encoding: 'utf8', timeout: 60000 });
	const items = [
		component('electron', 'Electron', manifest(join(resources, 'package.json')).nativeBuild.target, 'MIT'),
		...desktopComponents(resources), ...runtimeComponents(tree)
	].sort((a, b) => a.origin.localeCompare(b.origin, 'en') || a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en'));
	checkDesktopPolicy(items);
	checkModuleVersions(items, readFileSync(join(cwd, 'pnpm-lock.yaml'), 'utf8'));
	const extensionFolders = readdirSync(join(resources, 'extensions'), { withFileTypes: true })
		.filter(entry => entry.isDirectory() && entry.name !== 'node_modules').map(entry => entry.name).sort();
	const files = ['node_modules.asar', 'LICENSE.txt', 'ThirdPartyNotices.txt'];
	const notices = manifest(join(resources, 'product.json')).builtInExtensions;
	for (const { name } of notices) {
		assert(/^[\w.-]+$/.test(name) && name !== '..' && name !== '.', 'Unexpected built-in extension');
		files.push('extensions/' + name + '/ThirdPartyNotices.txt');
	}
	const digests = {
		...Object.fromEntries(locks.map(file => [file, sha256(join(cwd, file))])),
		...Object.fromEntries(files.map(file => [file, sha256(join(resources, file))])),
		runtime: sha256(runtime)
	};
	const bill = makeBill(items, version, commit, target);
	mkdirSync(out);
	writeFileSync(join(out, 'licenses.json'), JSON.stringify({ version, commit, target, digests, extensionFolders, items }, undefined, 2) + '\n', { flag: 'wx' });
	writeFileSync(join(out, 'sbom.cdx.json'), JSON.stringify(bill, undefined, 2) + '\n', { flag: 'wx' });
	console.log('Inventory complete', commit, target, items.length, 'components,', items.filter(item => !item.license || item.license.startsWith('SEE LICENSE')).length, 'without a specific license declaration');
}
