/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Run on Apple Silicon with node --experimental-strip-types --test scripts/nyala/macos-bundle.test.ts.
// The only started test processes are copies of /bin/sleep, outside the signed fixture.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { assertStopped, inspectBundle } from './macos-bundle.ts';

const commit = 'abcde12345'.repeat(4);
const version = '0.0.1-dev.0';
const product = {
	nameShort: 'Nyala Studio', nameLong: 'Nyala Studio', applicationName: 'nyala-studio', urlProtocol: 'nyala',
	dataFolderName: '.nyala-studio', darwinBundleIdentifier: 'dev.nyala.studio', version, commit,
};

describe('local macOS bundle', { skip: process.platform !== 'darwin' || process.arch !== 'arm64' }, () => {
	let root: string;
	let executable: string;
	let serial = 0;

	before(() => {
		root = mkdtempSync(join(tmpdir(), 'nyala-bundle-'));
		executable = join(root, 'program');
		execFileSync('/usr/bin/clang', ['-arch', 'arm64', '-x', 'c', '-', '-o', executable], { input: 'int main(void) { return 0; }' });
	});

	after(() => rmSync(root, { recursive: true, force: true }));

	/** Only sign files created by this test under its private temporary directory. */
	function fixture(overrides: Record<string, unknown> = {}, identifier = product.darwinBundleIdentifier): string {
		const app = join(root, String(++serial), 'previous.app');
		const mac = join(app, 'Contents', 'MacOS');
		const resources = join(app, 'Contents', 'Resources', 'app');
		const sidecar = join(mac, 'nyala-runtime');
		mkdirSync(mac, { recursive: true });
		mkdirSync(join(resources, 'out'), { recursive: true });
		writeFileSync(join(resources, 'product.json'), JSON.stringify({ ...product, ...overrides }));
		writeFileSync(join(resources, 'package.json'), JSON.stringify({ name: 'Nyala Studio', version, main: './out/main.js' }));
		writeFileSync(join(resources, 'out', 'main.js'), 'throw new Error();');
		const info = join(app, 'Contents', 'Info.plist');
		writeFileSync(info, JSON.stringify({
			CFBundleIdentifier: identifier, CFBundleDisplayName: 'Nyala Studio', CFBundleExecutable: 'Nyala Studio',
			CFBundleName: 'Nyala Studio', CFBundlePackageType: 'APPL', CFBundleVersion: version, CFBundleShortVersionString: version
		}));
		execFileSync('/usr/bin/plutil', ['-convert', 'xml1', info]);
		copyFileSync(executable, join(mac, 'Nyala Studio'));
		copyFileSync(executable, sidecar);
		const sign = ['--force', '--sign', '-', '--timestamp=none'];
		execFileSync('/usr/bin/codesign', [...sign, '--identifier', 'nyala-runtime', sidecar], { stdio: 'pipe' });
		execFileSync('/usr/bin/codesign', [...sign, '--deep', app], { stdio: 'pipe' });
		return app;
	}

	test('ad hoc signatures, a renamed backup and expected commit', () => {
		const app = fixture();
		const identity = inspectBundle(app, commit);
		assert.deepEqual(identity, {
			commit, version, codeHash: identity.codeHash,
			runtimeSha256: createHash('sha256').update(readFileSync(join(app, 'Contents/MacOS/nyala-runtime'))).digest('hex')
		});
		assert.match(identity.codeHash, /^[0-9a-f]{40}$/);
		assert.throws(() => inspectBundle(app, '0'.repeat(40)), /commit/i);
		const staged = join(dirname(app), 'staged.app');
		renameSync(app, staged);
		assert.deepEqual(inspectBundle(staged), identity);
		assertStopped(staged);
		assertStopped(app);
	});

	test('reject even re-signed bundles with the wrong product, portable path or source identity', () => {
		const wrongBundle = fixture({}, 'dev.unrelated.app');
		assert.throws(() => inspectBundle(wrongBundle), /identity|identifier/i);
		for (const override of [
			{ commit: commit.toUpperCase() }, { commit: commit.slice(1) }, { commit: null }, { version: '2.0.0' },
			{ applicationName: 'code' }, { darwinBundleIdentifier: 'dev.unrelated.app' }, { dataFolderName: '.other' },
			{ portable: '../somewhere' }, { portable: null }
		]) {
			const app = fixture(override);
			assert.throws(() => inspectBundle(app), /identity|commit|version|portable/i);
		}
		assert.equal(inspectBundle(fixture({ portable: 'nyala-studio-portable-data' })).commit, commit);
	});

	test('require executable files and intact signatures on the runtime and the entire app', () => {
		const app = fixture();
		const runtime = join(app, 'Contents/MacOS/nyala-runtime');
		chmodSync(runtime, 0o644);
		assert.throws(() => inspectBundle(app), /execut/i);
		chmodSync(runtime, 0o755);
		appendFileSync(runtime, 'corruption');
		assert.throws(() => inspectBundle(app), /signature|codesign/i);
		const damagedApp = fixture();
		appendFileSync(join(damagedApp, 'Contents/Resources/app/out/main.js'), '// damaged');
		assert.throws(() => inspectBundle(damagedApp), /signature|codesign/i);
	});

	test('both the main program and runtime must contain a native arm64 executable', () => {
		const intel = join(root, 'x86_64-only');
		execFileSync('/usr/bin/clang', ['-arch', 'x86_64', '-x', 'c', '-', '-o', intel], { input: 'int main(void) { return 0; }' });
		for (const file of ['Nyala Studio', 'nyala-runtime']) {
			const app = fixture();
			copyFileSync(intel, join(app, 'Contents/MacOS', file));
			assert.throws(() => inspectBundle(app), /arm64|otool/i);
		}
	});

	test('reject links at each critical path, including the bundle root', () => {
		const app = fixture();
		for (const path of ['', 'Contents', 'Contents/Info.plist', 'Contents/MacOS', 'Contents/MacOS/Nyala Studio', 'Contents/MacOS/nyala-runtime',
			'Contents/Resources', 'Contents/Resources/app', 'Contents/Resources/app/product.json', 'Contents/Resources/app/package.json',
			'Contents/Resources/app/out', 'Contents/Resources/app/out/main.js', 'Contents/_CodeSignature', 'Contents/_CodeSignature/CodeResources']) {
			const target = join(app, path);
			const actual = join(root, 'original');
			renameSync(target, actual);
			symlinkSync(actual, target);
			try {
				assert.throws(() => inspectBundle(app), /symlink|symbolic link/i, path);
				if (path === '') {
					assert.throws(() => assertStopped(app), /symlink|symbolic link/i);
				}
			} finally {
				rmSync(target);
				renameSync(actual, target);
			}
		}
	});

	test('literal paths with spaces and regex characters, helpers and a disguised argv[0]', async () => {
		const programs = ['Contents/MacOS/Nyala Studio', 'Contents/MacOS/nyala-runtime', 'Contents/Frameworks/Helper.app/Contents/MacOS/Helper'];
		const apps = ['Nyala AA test.app', 'Sidecar.app', 'Helper (QA).app', 'Nyala [AB]+ (test).app'].map(name => join(root, name));
		for (const app of apps) {
			for (const program of programs) {
				const path = join(app, program);
				mkdirSync(dirname(path), { recursive: true });
				copyFileSync('/bin/sleep', path);
			}
		}
		// Each live path has just one process. Only lsof can find the renamed sidecar.
		const children = programs.map((program, index) => spawn(join(apps[index], program), ['5'], {
			argv0: index === 1 ? 'other' : undefined, stdio: 'ignore'
		}));
		const exited = children.map(child => once(child, 'exit'));
		try {
			await Promise.all(children.map(child => once(child, 'spawn')));
			for (const app of apps.slice(0, 3)) {
				assert.throws(() => assertStopped(app), /running|quit/i);
			}
			// A regex built from this literal path would also match the first app.
			assertStopped(apps[3]);
		} finally {
			await Promise.all(exited);
		}
		assertStopped(apps[0]);
	});
});
