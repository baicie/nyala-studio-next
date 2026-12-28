/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Run after install-macos.sh --build-only. No install path, package or profile can be supplied.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { localActions, readReceipt } from './install-macos.ts';
import { assertStopped, inspectBundle } from './macos-bundle.ts';
import { MacInstall, withLock } from './macos-install.ts';

const checkout = resolve(import.meta.dirname, '../..');
const parent = resolve(checkout, '..');
const name = 'Nyala Studio.app';
const source = join(parent, 'VSCode-darwin-arm64', name);
const build = join(checkout, '.build');

function directoryId(path: string): string {
	const stat = lstatSync(path, { bigint: true });
	assert(stat.isDirectory() && realpathSync(path) === path);
	return stat.dev + '-' + stat.ino;
}

function exercise(systemTrash: boolean): void {
	const sha = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
	assert.match(sha, /^[0-9a-f]{40}$/);
	directoryId(build);
	const expected = readReceipt(join(build, 'nyala-macos.json'), sha);
	directoryId(source);
	assert.deepStrictEqual(inspectBundle(source, sha), expected);
	console.log('PASS  macOS package matches current commit and build receipt', sha);

	// Keep the nested smoke profile and its IPC socket below Darwin's path limit.
	const root = mkdtempSync('/private/tmp/nyala-mac-');
	const rootId = directoryId(root);
	const applications = join(root, 'Applications');
	const app = join(applications, name);
	const discarded = join(root, 'discarded.app');
	const sibling = join(applications, 'unrelated.txt');
	const marker = randomUUID();
	mkdirSync(applications);
	writeFileSync(sibling, marker, { flag: 'wx' });
	console.log('Isolated installation and smoke evidence:', root);

	// The SQLite smoke creates its own user-data, shared-data and extensions under TMPDIR.
	// Keep that evidence for inspection and check the actual test profile after uninstall.
	process.env.TMPDIR = root;
	withLock(applications, fd => {
		const actions = localActions(fd, false);
		const installer = new MacInstall(applications, actions);
		installer.install(source, expected);
		const installedId = directoryId(app);
		assert.deepStrictEqual(inspectBundle(app, sha), expected);
		assertStopped(app);

		execFileSync(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, 'smoke-sqlite.ts'), '--app', app,
			'--catalog-only', '--evidence', join(root, 'workbench')], { stdio: 'inherit', timeout: 240_000 });
		execFileSync(process.execPath, ['--experimental-strip-types', join(import.meta.dirname, 'smoke-assistant-mcp.ts'), '--runtime', join(app, 'Contents', 'MacOS', 'nyala-runtime')], { stdio: 'inherit', timeout: 60_000 });
		const runs = readdirSync(root).filter(entry => /^nyala-sqlite-smoke-\d+$/.test(entry));
		assert.equal(runs.length, 1);
		const evidence = join(root, runs[0]);
		const result = JSON.parse(readFileSync(join(evidence, 'result.json'), 'utf8'));
		assert(result.result === 'PASS' && result.app === app && result.commit === sha && result.steps.length > 0);
		const profile = join(evidence, 'user-data', 'User');
		directoryId(profile);
		const settings = join(profile, 'settings.json');
		const before = readFileSync(settings);
		const sentinel = join(profile, 'nyala-uninstall-sentinel');
		writeFileSync(sentinel, marker, { flag: 'wx' });
		console.log('PASS  Isolated installation, SQLite query and clean exit');

		let removed = 0;
		const trash = actions.trash;
		actions.trash = target => {
			assert.equal(target, app);
			assert.equal(directoryId(root), rootId);
			assert.equal(directoryId(target), installedId);
			assert.equal(++removed, 1);
			if (systemTrash) {
				trash(target);
			} else {
				assert(!lstatSync(discarded, { throwIfNoEntry: false }));
				renameSync(target, discarded);
			}
		};
		installer.uninstall();
		assert.equal(removed, 1);
		assert.deepStrictEqual(readdirSync(applications).sort(), ['.nyala-studio-install', 'unrelated.txt']);
		const state = join(applications, '.nyala-studio-install');
		assert.deepStrictEqual(readdirSync(state), ['state.json']);
		assert.deepStrictEqual(JSON.parse(readFileSync(join(state, 'state.json'), 'utf8')), { schemaVersion: 1, previous: null });
		assert.equal(readFileSync(sibling, 'utf8'), marker);
		assert.equal(readFileSync(sentinel, 'utf8'), marker);
		assert.deepStrictEqual(readFileSync(settings), before);
		if (!systemTrash) {
			// Only remove the stopped, verified temporary copy. Never empty the system Trash.
			assertStopped(discarded);
			assert.equal(directoryId(root), rootId);
			assert.equal(directoryId(discarded), installedId);
			rmSync(discarded, { recursive: true });
		}
		console.log('PASS  Only the test app was removed. Settings and unrelated files survived.', systemTrash ? 'System Trash' : 'Private simulated Trash');
	});
}

const { values } = parseArgs({ options: { 'system-trash': { type: 'boolean' } } });
assert(process.platform === 'darwin' && process.arch === 'arm64' && process.getuid?.() !== 0, 'Requires a regular macOS arm64 user.');
if (values['system-trash']) {
	assert(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted', 'System Trash is reserved for GitHub-hosted CI.');
}
const systemTrash = !!values['system-trash'] && existsSync('/usr/bin/trash');
if (!systemTrash) {
	console.log('NOT RUN  System Trash. Using a private simulated Trash for this smoke.');
}
withLock(parent, () => exercise(systemTrash));
