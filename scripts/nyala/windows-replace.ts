/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { describePackage, inspectTree, verifyInstalled, verifyManagedFile, type WindowsBundle } from './windows-package.ts';

interface Installation {
	readonly id: string;
	readonly commit: string;
	readonly version: string;
	readonly sha256: string;
}

interface Journal {
	readonly schemaVersion: 1;
	readonly parent: string;
	readonly original: Installation;
	readonly change?: {
		readonly pid: number;
		readonly next: Installation;
		readonly approved: boolean;
	};
}

function directory(path: string): string | undefined {
	const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!stat) {
		return undefined;
	}
	assert(stat.isDirectory() && stat.ino !== 0n, 'Unexpected directory or junction: ' + path);
	return stat.dev + '-' + stat.ino;
}

function inspect(path: string, commit: string, expected?: WindowsBundle) {
	const id = directory(path);
	assert(id, 'Missing application: ' + path);
	const tree = inspectTree(path);
	const bundle = describePackage(path, commit, tree);
	if (expected) {
		assert.deepStrictEqual(bundle, expected, 'Unexpected application payload');
	}
	assert(tree.uninstall.has('unins000.exe') && tree.uninstall.has('unins000.dat'), 'Missing Inno Setup files');
	const sha256 = createHash('sha256').update(JSON.stringify([bundle, tree.directories, [...tree.uninstall]])).digest('hex');
	assert.equal(directory(path), id, 'Application changed during verification');
	return { tree, identity: { id, commit, version: bundle.version, sha256 } };
}

function verify(path: string, expected: Installation) {
	assert.equal(directory(path), expected.id, 'Application directory was replaced: ' + path);
	const { tree, identity } = inspect(path, expected.commit);
	assert.deepStrictEqual(identity, expected, 'Unexpected application or user files: ' + path);
	return tree;
}

/** Only touch files from the pre-rename snapshot. A partial cleanup can never become a recovery source. */
function discard(path: string, expected: Installation, tree: ReturnType<typeof inspectTree>): void {
	const root = realpathSync.native(path);
	const buffer = Buffer.alloc(1024 * 1024);
	function checked(name: string): string {
		const entry = join(root, name);
		assert(directory(path) === expected.id && realpathSync.native(entry) === entry, 'Replacement directory changed during cleanup');
		return entry;
	}
	for (const [name, digest] of [...tree.payload, ...tree.uninstall]) {
		const file = checked(name);
		verifyManagedFile(file, digest, buffer);
		unlinkSync(file);
	}
	for (const name of tree.directories.reverse()) {
		rmdirSync(checked(name));
	}
	rmdirSync(checked(''));
}

function move(from: string, to: string, expected: Installation): void {
	assert(directory(from) === expected.id && !directory(to), 'Unexpected directory during replacement');
	renameSync(from, to);
}

/** Only the fixed siblings of this installation can participate. No paths are loaded from disk. */
export class WindowsReplacement {
	private readonly app: string;
	private readonly stage: string;
	private readonly backup: string;
	private readonly journal: string;
	private readonly assertStopped: () => void;

	constructor(app: string, journal: string, assertStopped: () => void) {
		this.app = app;
		this.stage = app + '.incoming';
		this.backup = app + '.previous';
		this.journal = journal;
		this.assertStopped = assertStopped;
	}

	private parent(): string {
		const parent = directory(dirname(this.app));
		assert(parent && directory(dirname(this.journal)), 'Missing Programs or build directory');
		return parent;
	}

	private read(): Journal {
		const parent = this.parent();
		const stat = lstatSync(this.journal);
		assert(stat.isFile() && stat.nlink === 1 && stat.size <= 4096, 'Unsafe replacement journal');
		const state: Journal = JSON.parse(readFileSync(this.journal, 'utf8'));
		assert(state?.schemaVersion === 1 && state.parent === parent, 'Wrong installation directory or journal version');
		const change = state.change;
		if (change !== undefined) {
			assert(change && Number.isSafeInteger(change.pid) && change.pid > 0 && typeof change.approved === 'boolean' &&
				change.next.version === state.original.version && change.next.id !== state.original.id, 'Invalid replacement state');
		}
		for (const value of change ? [state.original, change.next] : [state.original]) {
			assert(value && /^\d+-\d+$/.test(value.id) && /^[0-9a-f]{40}$/.test(value.commit) &&
				/^[0-9a-f]{64}$/.test(value.sha256) && typeof value.version === 'string', 'Invalid installation identity');
		}
		return state;
	}

	private write(state: Journal): void {
		assert.equal(this.parent(), state.parent, 'Programs directory changed');
		const temp = this.journal + '.' + process.pid;
		writeFileSync(temp, JSON.stringify(state), { flag: 'wx', flush: true });
		renameSync(temp, this.journal);
	}

	private reportLeftovers(): void {
		const prefix = basename(this.app) + '.retired-';
		for (const entry of readdirSync(dirname(this.app))) {
			if (entry.startsWith(prefix) && /^[a-f0-9-]{36}$/.test(entry.slice(prefix.length))) {
				console.warn('Preserved after interrupted cleanup. Inspect manually:', join(dirname(this.app), entry));
			}
		}
	}

	checkFresh(): void {
		if (lstatSync(this.journal, { throwIfNoEntry: false })) {
			assert(!this.read().change, 'Interrupted replacement. Run --recover first.');
		}
		assert(!directory(this.stage) && !directory(this.backup), 'Untracked .incoming or .previous directory. Inspect and preserve it elsewhere before retrying.');
	}

	/** Called only after the verified setup has installed into an empty destination. */
	record(expected: WindowsBundle): void {
		this.checkFresh();
		const { identity } = inspect(this.app, expected.commit, expected);
		this.write({ schemaVersion: 1, parent: this.parent(), original: identity });
	}

	replace(source: string, expected: WindowsBundle, smoke: () => void): void {
		this.checkFresh();
		this.assertStopped();
		const state = this.read();
		this.reportLeftovers();
		const original = state.original;
		assert(!state.change, 'Interrupted replacement. Run --recover first.');
		assert.equal(original.version, expected.version, 'Replacement requires the same candidate version');
		const old = verify(this.app, original);
		const candidate = inspectTree(source, true);
		verifyInstalled(source, expected, candidate);
		// Keep the registered Inno uninstall log valid: all managed file names must stay identical.
		assert(isDeepStrictEqual([...candidate.payload.keys()], [...old.payload.keys()]), 'Changed installer file list requires a fresh install');
		// Until the full candidate is verified, the original is live and untouched.
		// A partial copy is untrusted and must never be removed automatically.
		mkdirSync(this.stage);
		const stageId = directory(this.stage);
		for (const name of old.directories) {
			mkdirSync(join(this.stage, name));
		}
		for (const name of [...old.payload.keys(), ...old.uninstall.keys()]) {
			copyFileSync(join(old.uninstall.has(name) ? this.app : source, name), join(this.stage, name), constants.COPYFILE_EXCL);
		}
		const { tree, identity: next } = inspect(this.stage, expected.commit, expected);
		assert.equal(next.id, stageId);
		assert.deepStrictEqual(tree.uninstall, old.uninstall);
		assert.deepStrictEqual(tree.directories, old.directories);
		const change = { pid: process.pid, next, approved: false };
		assert.deepStrictEqual(this.read(), state, 'Installation journal changed during staging');
		assert(directory(this.app) === original.id && !directory(this.backup) && directory(this.stage) === next.id,
			'Unexpected installation directories after staging');
		this.write({ ...state, change });
		try {
			verify(this.app, original);
			this.assertStopped();
			move(this.app, this.backup, original);
			move(this.stage, this.app, next);
			verify(this.app, next);
			smoke();
			this.assertStopped();
			verify(this.app, next);
			this.write({ ...state, change: { ...change, approved: true } });
		} catch (error) {
			try {
				this.finish(this.read());
			} catch (recoveryError) {
				throw new AggregateError([error, recoveryError], 'Preserved both installations. Quit Nyala Studio and check --recover.');
			}
			throw error;
		}
		this.finish(this.read());
	}

	recover(): void {
		const state = this.read();
		this.reportLeftovers();
		if (state.change) {
			try {
				process.kill(state.change.pid, 0);
				assert.fail('The replacement process is still running');
			} catch (error) {
				if (!(error instanceof Error && Reflect.get(error, 'code') === 'ESRCH')) {
					throw error;
				}
			}
		}
		this.finish(state);
	}

	private finish(state: Journal): void {
		this.assertStopped();
		const { original, change } = state;
		if (!change) {
			verify(this.app, original);
			this.checkFresh();
			return;
		}
		const { next, approved } = change;
		if (approved) {
			assert(!directory(this.stage), 'Unexpected staged application');
			verify(this.app, next);
		} else {
			if (directory(this.backup)) {
				verify(this.backup, original);
				if (directory(this.app)) {
					verify(this.app, next);
					move(this.app, this.stage, next);
				}
				move(this.backup, this.app, original);
			}
			verify(this.app, original);
		}
		// Never partially delete a tree still required by --recover. A crash between the
		// rename and the journal commit leaves only the verified live app to finalize.
		const obsolete = approved ? original : next;
		const pending = approved ? this.backup : this.stage;
		const retired = this.app + '.retired-' + randomUUID();
		const tree = directory(pending) ? verify(pending, obsolete) : undefined;
		if (tree) {
			move(pending, retired, obsolete);
		}
		const live = approved ? next : original;
		assert(directory(this.app) === live.id && !directory(this.stage) && !directory(this.backup), 'Installation changed during cleanup');
		this.write({ schemaVersion: 1, parent: state.parent, original: live });
		if (tree) {
			try {
				discard(retired, obsolete, tree);
			} catch (error) {
				console.warn('Cleanup incomplete. Inspect manually:', retired, error);
			}
		}
	}
}
