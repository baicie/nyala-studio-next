/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { assertStopped, inspectBundle, type BundleIdentity } from './macos-bundle.ts';
import { MacInstall, validateIdentity, withLock, type InstallActions } from './macos-install.ts';
import { checkPackageOutput } from './package-output.ts';

const root = resolve(import.meta.dirname, '../..');
const output = resolve(root, '../VSCode-darwin-arm64');
const candidate = join(output, 'Nyala Studio.app');
const build = join(root, '.build');
const receipt = join(build, 'nyala-macos.json');
const applications = '/Applications';
const usage = `Usage: scripts/nyala/install-macos.sh [operation] [--no-open]
  (default)       Build, verify, install and run an isolated SQLite desktop smoke test
  --build-only    Build and verify a local arm64 preview without installing
  --install-only  Install the verified build for the current Git commit
  --status        Show installed and previous versions and pending recovery
  --rollback      Reinstall the previous copy and keep the current one as backup
  --recover       Resume an interrupted operation without starting the app
  --uninstall --confirm   Move the app and its backup to Trash, keeping user data
  --no-open       Skip opening the normal window after install or rollback
Quit Nyala Studio before replacement or removal. Never run this installer with sudo.`;

export function parseOptions(args: string[]) {
	const flag = { type: 'boolean' } as const;
	const { values } = parseArgs({
		args, strict: true, allowPositionals: false,
		options: {
			'build-only': flag, 'install-only': flag, status: flag, rollback: flag, recover: flag,
			uninstall: flag, confirm: flag, 'no-open': flag, help: flag
		}
	});
	const operations = (['help', 'build-only', 'install-only', 'status', 'rollback', 'recover', 'uninstall'] as const).filter(key => values[key]);
	assert(operations.length <= 1, 'Choose a single operation.');
	const operation = operations.at(0) ?? 'install';
	assert((operation === 'uninstall') === !!values.confirm, 'Only --uninstall --confirm permits removal.');
	assert(!values['no-open'] || ['install', 'install-only', 'rollback'].includes(operation), '--no-open requires installation or rollback.');
	return { operation, open: !values['no-open'] } as const;
}

function run(fd: number, executable: string, args: string[]): void {
	execFileSync(executable, args, { cwd: root, stdio: ['inherit', 'inherit', 'inherit', fd] });
}

function waitForSmokeExit(path: string): void {
	// A failing smoke may still be winding down. Never kill a user's processes.
	for (let attempt = 0; attempt < 10; attempt++) {
		try {
			assertStopped(path);
			break;
		} catch (error) {
			if (attempt === 9) {
				throw error;
			}
			execFileSync('/bin/sleep', ['0.5']);
		}
	}
}

export function localActions(fd: number, open: boolean): InstallActions {
	return {
		inspect: inspectBundle,
		stopped: assertStopped,
		copy: (source, target) => run(fd, '/usr/bin/ditto', [source, target]),
		trash: path => run(fd, '/usr/bin/trash', [path]),
		smoke: path => {
			try {
				run(fd, process.execPath, ['--experimental-strip-types', 'scripts/nyala/smoke-sqlite.ts', '--app', path]);
			} finally {
				waitForSmokeExit(path);
			}
		},
		open: path => {
			if (open) {
				execFileSync('/usr/bin/open', ['-g', path]);
			}
		}
	};
}

function commit(): string {
	const sha = execFileSync('/usr/bin/git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
	assert.match(sha, /^[0-9a-f]{40}$/);
	return sha;
}

export function readReceipt(path: string, sha: string): BundleIdentity {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	assert(stat?.isFile() && stat.size <= 4096, 'Missing or unsafe build receipt. Run --build-only first.');
	const manifest = JSON.parse(readFileSync(path, 'utf8'));
	assert(manifest?.schemaVersion === 1, 'Unknown build receipt version.');
	validateIdentity(manifest.bundle);
	assert.equal(manifest.bundle.commit, sha, 'Build belongs to a different commit. Run --build-only again.');
	return manifest.bundle;
}

function prepare(fd: number, reuse: boolean): BundleIdentity {
	checkPackageOutput(output);
	for (const path of [build, candidate, join(root, 'out-vscode-min')]) {
		const stat = lstatSync(path, { throwIfNoEntry: false });
		assert(!stat || stat.isDirectory(), 'Unsafe build directory: ' + path);
	}
	const sha = commit();
	if (reuse) {
		return readReceipt(receipt, sha);
	}
	rmSync(receipt, { force: true });
	run(fd, '/bin/bash', ['scripts/nyala/package-macos.sh', sha]);
	const bundle = inspectBundle(candidate, sha);
	assert.equal(commit(), sha, 'Source commit changed while packaging.');
	const temporary = receipt + '.' + process.pid;
	writeFileSync(temporary, JSON.stringify({ schemaVersion: 1, bundle }), { flag: 'wx', mode: 0o600 });
	renameSync(temporary, receipt);
	console.log('Verified local preview:', candidate, bundle);
	return bundle;
}

function main(): void {
	const { operation, open } = parseOptions(process.argv.slice(2));
	if (operation === 'help') {
		console.log(usage);
		return;
	}
	assert(process.platform === 'darwin' && process.arch === 'arm64' && process.getuid?.() !== 0, 'Use a regular macOS arm64 user account.');
	const install = (bundle: BundleIdentity) => withLock(applications, fd => {
		assert.equal(commit(), bundle.commit, 'Source commit changed before installation.');
		new MacInstall(applications, localActions(fd, open)).install(candidate, bundle);
	});
	if (operation === 'install' || operation === 'build-only' || operation === 'install-only') {
		// Sibling checkouts share the Code OSS build output. Lock before reading or rebuilding it.
		withLock(resolve(root, '..'), fd => {
			const bundle = prepare(fd, operation === 'install-only');
			if (operation !== 'build-only') {
				install(bundle);
			}
		});
	} else {
		withLock(applications, fd => new MacInstall(applications, localActions(fd, open))[operation]());
	}
}

if (import.meta.main) {
	try {
		main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		if (error instanceof AggregateError) {
			for (const cause of error.errors) {
				console.error(cause instanceof Error ? cause.message : cause);
			}
		}
		console.error('For available operations use --help. Check --status before retrying.');
		process.exitCode = 1;
	}
}
