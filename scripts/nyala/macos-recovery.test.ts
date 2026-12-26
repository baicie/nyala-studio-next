/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fixture, openFixture } from './macos-install.fixture.ts';
import { withLock } from './macos-install.ts';

function locked(root: string, run: () => void): void {
	if (process.platform === 'darwin') {
		withLock(root, run);
	} else {
		run();
	}
}

// Only the child enters this branch. A thrown error would run the installer's cleanup.
if (process.argv[2] === '--interrupt') {
	const [, , , operation, point] = process.argv;
	const root = process.cwd();
	assert.strictEqual(dirname(root), realpathSync(tmpdir()));
	assert.match(basename(root), /^nyala install \[test\]-[\w-]{6}$/);
	assert.strictEqual(readFileSync(join(root, 'test profile'), 'utf8'), 'retained');
	const f = openFixture(root);
	const interrupt = (): never => {
		writeSync(1, point);
		process.kill(process.pid, 'SIGKILL');
		assert.fail('SIGKILL was ignored');
	};
	if (point === 'partial') {
		f.actions.copy = (_, target) => {
			writeFileSync(join(target, 'partial'), 'incomplete');
			interrupt();
		};
	} else if (point === 'copy') {
		const copy = f.actions.copy;
		f.actions.copy = (source, target) => {
			copy(source, target);
			interrupt();
		};
	} else if (point === 'approved') {
		f.actions.open = () => {
			f.actions.stopped = path => {
				if (path === f.previous) {
					interrupt();
				}
			};
		};
	} else if (point === 'smoke' || point === 'open' || point === 'stopped' || point === 'inspect') {
		f.actions[point] = interrupt;
	} else {
		assert.fail('Unexpected interruption point');
	}
	locked(root, () => {
		if (operation === 'recover' || operation === 'rollback') {
			f.fresh()[operation]();
		} else {
			assert.strictEqual(operation, 'install');
			f.install('c');
		}
	});
	assert.fail('Installer did not reach ' + point);
}

function interrupt(root: string, operation: 'install' | 'rollback' | 'recover', point: 'partial' | 'copy' | 'smoke' | 'open' | 'stopped' | 'inspect' | 'approved'): void {
	const child = spawnSync(process.execPath, ['--experimental-strip-types', import.meta.filename, '--interrupt', operation, point], {
		cwd: root, encoding: 'utf8', timeout: 15_000,
	});
	assert.ifError(child.error);
	assert.strictEqual(child.signal, 'SIGKILL', child.stderr);
	assert.strictEqual(child.stdout, point);
}

function recoverTwice(root: string, current?: string, previous?: string): void {
	for (let i = 0; i < 2; i++) {
		const f = openFixture(root);
		f.actions.open = f.actions.smoke = () => assert.fail('Recovery must not launch an application');
		locked(root, () => f.fresh().recover());
		f.check(current, previous);
		for (const name of ['old.app', 'incoming.app', 'retired.app']) {
			assert.ok(!existsSync(join(f.state, name)));
		}
	}
}

function upgraded(t: TestContext) {
	const f = fixture(t);
	f.install('a');
	f.install('b');
	return f;
}

for (const scenario of ['first install', 'upgrade', 'rollback'] as const) {
	for (const point of ['copy', 'smoke', 'open'] as const) {
		test(`SIGKILL during ${scenario} at ${point} restores the exact prior pair and permits retry`, t => {
			const first = scenario === 'first install';
			const rollback = scenario === 'rollback';
			const f = first ? fixture(t) : upgraded(t);
			interrupt(f.root, rollback ? 'rollback' : 'install', point);
			if (point === 'copy') {
				assert.strictEqual(f.read(join(f.state, 'incoming.app')), rollback ? 'a' : 'c');
			} else {
				assert.strictEqual(f.read(f.live), rollback ? 'a' : 'c');
			}
			recoverTwice(f.root, first ? undefined : 'b', first ? undefined : 'a');
			if (rollback) {
				f.fresh().rollback();
				f.check('a', 'b');
			} else {
				f.install('c');
				f.check('c', first ? undefined : 'b');
			}
		});
	}
}

test('SIGKILL during an incomplete copy discards only the partial bundle', t => {
	const f = upgraded(t);
	interrupt(f.root, 'install', 'partial');
	f.check('b', 'a');
	assert.ok(existsSync(join(f.state, 'incoming.app', 'partial')));
	recoverTwice(f.root, 'b', 'a');
});

for (const operation of ['install', 'rollback'] as const) {
	test(`SIGKILL after approved ${operation} finishes backup rotation without reopening`, t => {
		const f = upgraded(t);
		interrupt(f.root, operation, 'approved');
		const current = operation === 'install' ? 'c' : 'a';
		f.check(current, 'a');
		assert.strictEqual(f.read(join(f.state, 'old.app')), 'b');
		recoverTwice(f.root, current, 'b');
	});
}

test('recovery survives further SIGKILLs during the running-app and identity checks', t => {
	const f = upgraded(t);
	interrupt(f.root, 'install', 'smoke');
	interrupt(f.root, 'recover', 'stopped');
	interrupt(f.root, 'recover', 'inspect');
	recoverTwice(f.root, 'b', 'a');
});

for (const { name, point, replacement } of [
	{ name: 'incoming.app', point: 'partial', replacement: 'd' },
	{ name: 'live', point: 'open', replacement: 'c' }, // Even a valid clone has a different inode.
	{ name: 'retired.app', point: 'approved', replacement: 'd' },
] as const) {
	test(`recovery preserves an externally substituted ${name} after SIGKILL`, t => {
		const f = upgraded(t);
		interrupt(f.root, 'install', point);
		const path = name === 'live' ? f.live : join(f.state, name);
		const saved = join(f.root, 'saved.app');
		// At the interrupted rotation the previous app has yet to move to retired.app.
		renameSync(point === 'approved' ? f.previous : path, saved);
		f.create(path, replacement);
		for (let i = 0; i < 2; i++) {
			assert.throws(() => openFixture(f.root).fresh().recover());
			assert.strictEqual(f.read(path), replacement);
		}
		// Restore the original inode and finish recovery twice from the interrupted state.
		renameSync(path, join(f.root, 'foreign.app'));
		renameSync(saved, path);
		if (point === 'approved') {
			recoverTwice(f.root, 'c', 'b');
		} else {
			recoverTwice(f.root, 'b', 'a');
		}
	});
}
