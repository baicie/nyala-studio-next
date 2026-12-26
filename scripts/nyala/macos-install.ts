/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// A single writer owns this directory on the destination volume. The journal
// contains identities, never paths supplied by a package or a previous run.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BundleIdentity } from './macos-bundle.ts';

export interface InstallActions {
	inspect(app: string): BundleIdentity;
	stopped(app: string): void;
	copy(source: string, destination: string): void;
	smoke(app: string): void;
	open(app: string): void;
	trash(app: string): void;
}

type Change = {
	before: BundleIdentity | null;
	liveId: string | null;
	backupId: string | null;
} & (
	| { phase: 'creating' | 'removing' }
	| { phase: 'copying'; inode: string }
	| { phase: 'switching' | 'approved'; next: BundleIdentity; inode: string }
);

interface State {
	schemaVersion: 1;
	previous: BundleIdentity | null;
	change?: Change;
}

export function withLock<T>(directory: string, run: (fd: number) => T): T {
	// Darwin lockf can lock a passed descriptor. Holding it in the caller
	// avoids stale PID checks and unlink/recreate races after a crash.
	const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		const lock = spawnSync('/usr/bin/lockf', ['-t', '0', '3'], { stdio: ['ignore', 'ignore', 'pipe', fd] });
		assert.equal(lock.status, 0, 'Installer busy or directory lock unavailable: ' + directory);
		return run(fd);
	} finally {
		closeSync(fd);
	}
}

function syncDirectory(path: string): void {
	const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

function info(path: string) {
	return lstatSync(path, { throwIfNoEntry: false, bigint: true });
}

function directory(path: string): string | undefined {
	const stat = info(path);
	if (!stat) {
		return undefined;
	}
	assert(stat.isDirectory(), 'Refusing non-directory or symbolic link: ' + path);
	return stat.dev + '-' + stat.ino;
}

function move(source: string, destination: string): void {
	assert(directory(source) && !info(destination), 'Unsafe rename from ' + source + ' to ' + destination);
	renameSync(source, destination);
}

export function validateIdentity(value: unknown): asserts value is BundleIdentity {
	assert(value && typeof value === 'object', 'Missing bundle identity');
	const record = value as Record<string, unknown>;
	assert(Object.keys(record).length === 4 &&
		typeof record.commit === 'string' && /^[0-9a-f]{40}$/.test(record.commit) &&
		typeof record.codeHash === 'string' && /^[0-9a-f]{40}$/.test(record.codeHash) &&
		typeof record.runtimeSha256 === 'string' && /^[0-9a-f]{64}$/.test(record.runtimeSha256) &&
		typeof record.version === 'string' && /^[0-9][0-9a-z.+-]{0,79}$/i.test(record.version), 'Invalid bundle identity');
}

function validId(id: unknown): boolean {
	return typeof id === 'string' && /^\d+-\d+$/.test(id);
}

function readState(path: string): State {
	const stat = info(path);
	if (!stat) {
		return { schemaVersion: 1, previous: null };
	}
	assert(stat.isFile() && stat.size <= 4096n && stat.nlink === 1n, 'Unsafe installer journal');
	const state: State = JSON.parse(readFileSync(path, 'utf8'));
	assert(state?.schemaVersion === 1, 'Unknown installer journal version');
	if (state.previous !== null) {
		validateIdentity(state.previous);
	}
	const change = state.change;
	if (change !== undefined) {
		assert(change && ['removing', 'creating', 'copying', 'switching', 'approved'].includes(change.phase), 'Invalid installation phase');
		if (change.before !== null) {
			validateIdentity(change.before);
		}
		assert(change.before ? validId(change.liveId) : change.liveId === null, 'Invalid installed directory identity');
		assert(state.previous ? validId(change.backupId) : change.backupId === null, 'Invalid backup directory identity');
		if (change.phase === 'copying' || change.phase === 'switching' || change.phase === 'approved') {
			assert(validId(change.inode), 'Invalid staged directory identity');
		}
		if (change.phase === 'switching' || change.phase === 'approved') {
			validateIdentity(change.next);
		}
	}
	return state;
}

export class MacInstall {
	private readonly root: string;
	private readonly actions: InstallActions;
	private readonly app: string;
	private readonly area: string;
	private readonly journal: string;
	private readonly previous: string;
	private readonly incoming: string;
	private readonly old: string;
	private readonly retired: string;

	constructor(applications: string, actions: InstallActions) {
		this.root = realpathSync(applications);
		this.actions = actions;
		this.app = join(this.root, 'Nyala Studio.app');
		this.area = join(this.root, '.nyala-studio-install');
		this.journal = join(this.area, 'state.json');
		this.previous = join(this.area, 'previous.app');
		this.incoming = join(this.area, 'incoming.app');
		this.old = join(this.area, 'old.app');
		this.retired = join(this.area, 'retired.app');
	}

	private read(): State {
		const stat = info(this.area);
		if (stat) {
			assert(stat.isDirectory() && stat.uid === BigInt(process.getuid!()) && (stat.mode & 0o077n) === 0n &&
				stat.dev === info(this.root)?.dev, 'Installer directory must be private, locally owned and on the target volume');
		}
		return readState(this.journal);
	}

	private write(state: State): void {
		if (!info(this.area)) {
			mkdirSync(this.area, { mode: 0o700 });
			syncDirectory(this.root);
		}
		const pending = this.journal + '.tmp';
		if (info(pending)) {
			assert(info(pending)?.isFile(), 'Unsafe journal staging file');
			unlinkSync(pending);
		}
		const fd = openSync(pending, 'wx', 0o600);
		try {
			writeFileSync(fd, JSON.stringify(state));
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(pending, this.journal);
		syncDirectory(this.area);
	}

	private verify(path: string, expected: BundleIdentity | null): void {
		const actual = directory(path) ? this.actions.inspect(path) : null;
		assert(isDeepStrictEqual(actual, expected), 'Unexpected application identity: ' + path);
	}

	private clean(): State {
		const state = this.read();
		assert(!state.change, 'Interrupted operation. Run --recover first.');
		assert(!info(this.incoming) && !info(this.old) && !info(this.retired), 'Unrecognized installer files. Preserved for inspection.');
		this.verify(this.previous, state.previous);
		return state;
	}

	private snapshot() {
		const liveId = directory(this.app) ?? null;
		const backupId = directory(this.previous) ?? null;
		if (liveId) {
			this.actions.stopped(this.app);
		}
		if (backupId) {
			this.actions.stopped(this.previous);
		}
		return { liveId, backupId, before: liveId ? this.actions.inspect(this.app) : null };
	}

	private checkPortable(): void {
		assert(!info(join(this.root, 'nyala-studio-portable-data')), 'Portable data next to the app overrides smoke isolation. Installation stopped.');
	}

	status(): void {
		const state = this.read();
		console.log('Pending operation:', state.change?.phase ?? 'none');
		if (state.change) {
			console.log('Quit Nyala Studio and run --recover. State directory:', this.area);
		} else {
			this.clean();
		}
		console.log('Installed:', directory(this.app) ? this.actions.inspect(this.app) : 'none');
		console.log('Previous:', state.previous ?? 'none');
	}

	install(source: string, expected: BundleIdentity): void {
		const state = this.clean();
		this.checkPortable();
		validateIdentity(expected);
		this.verify(source, expected);
		const snapshot = this.snapshot();
		const { before } = snapshot;
		if (isDeepStrictEqual(before, expected)) {
			console.log('Already installed. Keeping the existing rollback copy.');
			this.actions.smoke(this.app);
			this.verify(this.app, expected);
			this.actions.open(this.app);
			return;
		}
		this.write({ ...state, change: { phase: 'creating', ...snapshot } });
		try {
			mkdirSync(this.incoming);
			const inode = directory(this.incoming);
			assert(inode);
			this.write({ ...state, change: { phase: 'copying', ...snapshot, inode } });
			this.actions.copy(source, this.incoming);
			assert(directory(this.incoming) === inode, 'Staging directory replaced during copy');
			this.verify(this.incoming, expected);
			this.verify(this.app, before);
			assert.equal(directory(this.app) ?? null, snapshot.liveId);
			const change = { phase: 'switching', ...snapshot, next: expected, inode } as const;
			this.write({ ...state, change });
			if (before) {
				this.actions.stopped(this.app);
				move(this.app, this.old);
			}
			move(this.incoming, this.app);
			syncDirectory(this.root);
			this.verify(this.app, expected);
			this.checkPortable();
			this.actions.smoke(this.app);
			this.verify(this.app, expected);
			this.actions.open(this.app);
			// This is the decision point. No previous bundle is pruned before it.
			this.write({ ...state, change: { ...change, phase: 'approved' } });
		} catch (error) {
			try {
				this.recover();
			} catch (failure) {
				throw new AggregateError([error, failure], 'Could not complete recovery. Quit Nyala Studio and run --recover. Preserved ' + this.area);
			}
			throw error;
		}
		this.recover();
	}

	rollback(): void {
		const state = this.clean();
		assert(state.previous, 'No previous installation available');
		// Copy, never consume, the known good backup until it passes the same checks.
		this.install(this.previous, state.previous);
	}

	uninstall(): void {
		const state = this.clean();
		const snapshot = this.snapshot();
		const { before } = snapshot;
		if (before || state.previous) {
			this.write({ ...state, change: { phase: 'removing', ...snapshot } });
			this.recover();
		}
	}

	recover(): void {
		const state = this.read();
		const { previous, change } = state;
		if (!change) {
			this.clean();
			return;
		}
		const { before } = change;
		if (change.phase === 'removing') {
			for (const [path, identity, id] of [[this.app, before, change.liveId], [this.previous, previous, change.backupId]] as const) {
				if (directory(path)) {
					assert.equal(directory(path), id, 'Application replaced during uninstall');
					this.verify(path, identity);
					this.actions.stopped(path);
					this.actions.trash(path);
					assert(!info(path), 'Unable to move app to Trash');
				}
			}
			this.write({ schemaVersion: 1, previous: null });
			return;
		}

		if (change.phase === 'approved') {
			assert(directory(this.app) === change.inode, 'Installed application was replaced externally');
			this.verify(this.app, change.next);
			if (directory(this.retired)) {
				assert(before && previous && directory(this.retired) === change.backupId, 'Unexpected retired application');
			}
			if (before && directory(this.old)) {
				assert.equal(directory(this.old), change.liveId);
				this.verify(this.old, before);
				if (directory(this.previous)) {
					assert.equal(directory(this.previous), change.backupId);
					this.verify(this.previous, previous);
					this.actions.stopped(this.previous);
					move(this.previous, this.retired);
				}
				move(this.old, this.previous);
			}
			assert.equal(directory(this.previous) ?? null, change.liveId ?? change.backupId);
			this.verify(this.previous, before ?? previous);
			if (directory(this.retired)) {
				assert.equal(directory(this.retired), change.backupId);
				rmSync(this.retired, { recursive: true });
			}
			this.write({ schemaVersion: 1, previous: before ?? previous });
			console.log('Installation verified:', change.next.commit);
			return;
		}

		// An unapproved replacement must never be mistaken for a healthy install.
		// Reconcile actual paths even if the process died between two renames.
		if (change.phase === 'switching') {
			const saved = directory(this.old);
			if (saved) {
				assert.equal(saved, change.liveId);
				this.verify(this.old, before);
			}
			if ((saved || !before) && directory(this.app)) {
				assert(directory(this.app) === change.inode, 'Refusing to move an externally substituted application');
				this.actions.stopped(this.app);
				move(this.app, this.incoming);
			}
			if (saved) {
				move(this.old, this.app);
				syncDirectory(this.root);
			}
		}
		assert.equal(directory(this.app) ?? null, change.liveId);
		this.verify(this.app, before);
		if (directory(this.incoming)) {
			if (change.phase === 'creating') {
				// An interruption between mkdir and recording its inode can only leave an empty directory.
				rmdirSync(this.incoming);
			} else {
				assert((change.phase === 'switching' || change.phase === 'copying') && directory(this.incoming) === change.inode, 'Unexpected staging directory');
				rmSync(this.incoming, { recursive: true });
			}
		}
		this.write({ schemaVersion: 1, previous });
		console.log('Recovered the pre-install state:', before?.commit ?? 'no installed app');
	}
}
