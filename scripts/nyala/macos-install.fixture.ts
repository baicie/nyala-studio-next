/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { BundleIdentity } from './macos-bundle.ts';
import { MacInstall, type InstallActions } from './macos-install.ts';

function identity(tag: string): BundleIdentity {
	return { commit: tag.repeat(40), version: '0.0.1-dev.0', runtimeSha256: tag.repeat(64), codeHash: tag.repeat(40) };
}

export function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'nyala install [test]-')));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	writeFileSync(join(root, 'test profile'), 'retained');
	return openFixture(root);
}

/** Reopen the same simulated installation without resetting its apps, journal or profile. */
export function openFixture(root: string) {
	const live = join(root, 'Nyala Studio.app');
	const state = join(root, '.nyala-studio-install');
	const previous = join(state, 'previous.app');
	const profile = join(root, 'test profile');
	const read = (path: string) => readFileSync(join(path, 'identity'), 'utf8');
	const write = (path: string, value: string) => writeFileSync(join(path, 'identity'), value, { flag: 'wx' });
	const create = (path: string, value: string) => {
		mkdirSync(path);
		write(path, value);
	};
	const actions: InstallActions = {
		inspect: path => {
			const tag = read(path);
			assert.match(tag, /^[a-f]$/);
			return identity(tag);
		},
		stopped: () => {},
		copy: (source, target) => write(target, read(source)),
		smoke: () => {},
		open: () => {},
		trash: path => renameSync(path, join(root, 'trash-' + read(path))),
	};
	const fresh = () => new MacInstall(root, actions);
	const install = (tag: string) => {
		const source = join(root, tag + '.app');
		if (!existsSync(source)) {
			create(source, tag);
		}
		fresh().install(source, identity(tag));
	};
	const check = (active?: string, backup?: string) => {
		assert.strictEqual(existsSync(live) ? read(live) : undefined, active);
		assert.strictEqual(existsSync(previous) ? read(previous) : undefined, backup);
		assert.strictEqual(readFileSync(profile, 'utf8'), 'retained');
	};
	return { root, state, previous, live, actions, fresh, install, check, create, read };
}
