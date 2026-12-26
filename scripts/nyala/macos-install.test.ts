/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fixture } from './macos-install.fixture.ts';
import { withLock } from './macos-install.ts';

test('install, upgrade twice, repeat, switch to previous, uninstall without data loss', t => {
	const f = fixture(t);
	f.install('a');
	f.check('a');
	f.install('b');
	f.check('b', 'a');
	f.install('c');
	f.install('c');
	f.check('c', 'b');
	f.fresh().rollback();
	f.check('b', 'c');
	f.fresh().uninstall();
	f.check();
	f.fresh().recover();
	f.check();
});

for (const point of ['copy', 'smoke', 'open'] as const) {
	test(point + ' failure leaves no first install and preserves both prior versions on upgrade', t => {
		const f = fixture(t);
		const normal = f.actions[point];
		f.actions[point] = () => { throw new Error('injected failure'); };
		assert.throws(() => f.install('a'), /injected/);
		f.check();
		Object.assign(f.actions, { [point]: normal });
		f.install('a');
		f.install('b');
		f.actions[point] = () => { throw new Error('injected failure'); };
		assert.throws(() => f.install('c'), /injected/);
		f.check('b', 'a');
		assert.throws(() => f.fresh().rollback(), /injected/);
		f.check('b', 'a');
	});
}

test('corrupt staged bundle never replaces a working app', t => {
	const f = fixture(t);
	f.install('a');
	f.actions.copy = (_, path) => writeFileSync(join(path, 'identity'), 'b');
	assert.throws(() => f.install('c'));
	f.check('a');
});

test('interruption after activation can be recovered in a later process, even after a failed recovery', t => {
	const f = fixture(t);
	f.install('a');
	f.install('b');
	f.actions.smoke = () => {
		f.actions.stopped = () => { throw new Error('still running'); };
		throw new Error('smoke failed');
	};
	assert.throws(() => f.install('c'));
	assert.throws(() => f.fresh().recover());
	f.actions.stopped = () => {};
	f.fresh().recover();
	f.fresh().recover();
	f.check('b', 'a');
});

test('a running target, damaged backup or substituted bundle is never overwritten', t => {
	const f = fixture(t);
	f.install('a');
	f.install('b');
	f.actions.stopped = () => { throw new Error('busy'); };
	assert.throws(() => f.install('c'), /busy/);
	assert.throws(() => f.fresh().uninstall(), /busy/);
	f.check('b', 'a');
	f.actions.stopped = () => {};
	writeFileSync(join(f.previous, 'identity'), 'd');
	assert.throws(() => f.fresh().rollback());
	assert.throws(() => f.install('c'));
	f.check('b', 'd');
});

test('refuse portable data, links (including dangling ones), foreign apps and unknown journals', t => {
	const f = fixture(t);
	const portable = join(f.root, 'nyala-studio-portable-data');
	symlinkSync('missing', portable);
	assert.throws(() => f.install('a'));
	rmSync(portable);
	symlinkSync('missing', f.live);
	assert.throws(() => f.install('a'));
	rmSync(f.live);
	f.create(f.live, 'foreign');
	assert.throws(() => f.install('a'));
	f.check('foreign');
	if (!existsSync(f.state)) {
		mkdirSync(f.state, { mode: 0o700 });
	}
	writeFileSync(join(f.state, 'state.json'), '{"schemaVersion":500}');
	assert.throws(() => f.fresh().recover());
	f.check('foreign');
});

test('an installer cannot follow a linked state directory or a linked backup', t => {
	const f = fixture(t);
	symlinkSync(f.root, f.state);
	assert.throws(() => f.install('a'));
	rmSync(f.state);
	f.install('a');
	f.install('b');
	const original = join(f.root, 'original');
	renameSync(f.previous, original);
	symlinkSync(original, f.previous);
	assert.throws(() => f.fresh().rollback());
	assert.throws(() => f.fresh().uninstall());
	f.check('b', 'a');
});

test('the native directory lock rejects a contender and releases after failure', { skip: process.platform !== 'darwin' }, t => {
	const { root } = fixture(t);
	assert.throws(() => withLock(root, () => {
		assert.throws(() => withLock(root, () => assert.fail('unlocked')), /busy/i);
		throw new Error('release');
	}), /release/);
	withLock(root, () => {});
});

test('interrupted removal resumes only the recorded backup, leaving external replacements intact', t => {
	const f = fixture(t);
	f.install('a');
	f.install('b');
	const trash = f.actions.trash;
	f.actions.trash = path => {
		trash(path);
		throw new Error('interrupted');
	};
	assert.throws(() => f.fresh().uninstall(), /interrupted/);
	f.check(undefined, 'a');
	f.actions.trash = trash;
	f.create(f.live, 'b');
	assert.throws(() => f.fresh().recover());
	f.check('b', 'a');
	renameSync(f.live, join(f.root, 'outside.app'));
	f.fresh().recover();
	f.fresh().recover();
	f.check();
	assert.equal(f.read(join(f.root, 'outside.app')), 'b');
});

test('a missing live app between the two renames restores the original installation', t => {
	const f = fixture(t);
	f.install('a');
	f.install('b');
	f.actions.smoke = () => {
		renameSync(f.live, join(f.state, 'incoming.app'));
		throw new Error('activation failed');
	};
	assert.throws(() => f.install('c'), /activation failed/);
	f.check('b', 'a');
	f.fresh().recover();
	f.check('b', 'a');
});
