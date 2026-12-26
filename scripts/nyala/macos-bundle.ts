/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Local preview checks. Ad hoc signatures seal the files but do not authenticate a publisher.
// No executable in the candidate bundle is invoked during inspection.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export type BundleIdentity = {
	readonly commit: string;
	readonly version: string;
	readonly runtimeSha256: string;
	readonly codeHash: string;
};

const bundleId = 'dev.nyala.studio';
const name = 'Nyala Studio';

function requireCheck(valid: unknown, message: string): asserts valid {
	if (!valid) {
		throw new Error(message);
	}
}

/** Never pass paths through the shell or inherit tool overrides from the installer. */
function run(tool: string, args: string[]): string {
	const result = spawnSync(tool, args, {
		env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'en_US.UTF-8' },
		encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']
	});
	requireCheck(!result.error && !result.signal, `Unable to run ${basename(tool)} for bundle verification.`);
	if (tool === '/usr/sbin/lsof' && result.status === 1 && !result.stderr) {
		// A partial match also exits with one. A PID for either file blocks replacement.
		return result.stdout;
	}
	requireCheck(result.status === 0, `Bundle verification failed in ${basename(tool)}.`);
	if (tool === '/usr/bin/codesign') {
		return result.stderr; // codesign writes even successful --display output to stderr.
	}
	requireCheck(!result.stderr, `Unexpected diagnostics from ${basename(tool)}.`);
	return result.stdout;
}

/** Check each component before using it as a parent. Frameworks may have their own legitimate links. */
function entry(path: string, directory = false): string {
	const stat = lstatSync(path);
	requireCheck(!stat.isSymbolicLink(), `Unexpected symlink at ${path}.`);
	requireCheck(directory ? stat.isDirectory() : stat.isFile(), `Unexpected bundle file type at ${path}.`);
	return path;
}

function rootPath(app: string): string {
	requireCheck(process.platform === 'darwin' && app && !/[\x00-\x1f\x7f]/.test(app), 'Expected a macOS bundle path.');
	return resolve(app);
}

function binaries(root: string) {
	entry(root, true);
	const contents = entry(join(root, 'Contents'), true);
	const mac = entry(join(contents, 'MacOS'), true);
	return { contents, main: entry(join(mac, name)), runtime: entry(join(mac, 'nyala-runtime')) };
}

function json(text: string): Record<string, unknown> {
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		throw new Error('Invalid application identity JSON.');
	}
	requireCheck(data && typeof data === 'object' && !Array.isArray(data), 'Invalid application identity.');
	return data as Record<string, unknown>;
}

function manifest(file: string): Record<string, unknown> {
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		requireCheck(fstatSync(fd).size <= 1024 * 1024, 'Oversized application identity file.');
		return json(readFileSync(fd, 'utf8'));
	} finally {
		closeSync(fd);
	}
}

function sha256(file: string): string {
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const hash = createHash('sha256');
		const buffer = Buffer.allocUnsafe(64 * 1024);
		for (let count; (count = readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
			hash.update(buffer.subarray(0, count));
		}
		return hash.digest('hex');
	} finally {
		closeSync(fd);
	}
}

/** Check the executable slice, not just the permissions of an arbitrary signed file. */
function executable(file: string): void {
	requireCheck((lstatSync(file).mode & 0o111) !== 0, 'Bundle file is not executable.');
	accessSync(file, constants.X_OK);
	const header = run('/usr/bin/otool', ['-arch', 'arm64', '-hv', file]);
	requireCheck(/^MH_MAGIC_64\s+ARM64\s+ALL\s+\S+\s+EXECUTE\s+/m.test(header), 'Expected an arm64 Mach-O executable.');
}

/** Inspect the same sealed files in a build output, staged copy, installation or renamed backup. */
export function inspectBundle(app: string, expectedCommit?: string): BundleIdentity {
	const root = rootPath(app);
	const { contents, main, runtime } = binaries(root);
	const info = entry(join(contents, 'Info.plist'));
	const resources = entry(join(contents, 'Resources'), true);
	const application = entry(join(resources, 'app'), true);
	const productFile = entry(join(application, 'product.json'));
	const packageFile = entry(join(application, 'package.json'));
	const output = entry(join(application, 'out'), true);
	entry(join(output, 'main.js'));
	const signature = entry(join(contents, '_CodeSignature'), true);
	entry(join(signature, 'CodeResources'));

	const plist = json(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', info]));
	const product = manifest(productFile);
	const pkg = manifest(packageFile);
	requireCheck(plist.CFBundleIdentifier === bundleId && plist.CFBundleExecutable === name &&
		plist.CFBundleName === name && plist.CFBundleDisplayName === name && plist.CFBundlePackageType === 'APPL',
		'Unexpected macOS application identity.');
	requireCheck(product.darwinBundleIdentifier === bundleId && product.nameShort === name && product.nameLong === name &&
		product.applicationName === 'nyala-studio' && product.dataFolderName === '.nyala-studio' && product.urlProtocol === 'nyala' &&
		pkg.name === name && pkg.main === './out/main.js', 'Unexpected Nyala product identity.');
	requireCheck(product.portable === undefined || product.portable === 'nyala-studio-portable-data', 'Unexpected portable data path.');
	const { version, commit } = product;
	requireCheck(typeof version === 'string' && version.length <= 80 && /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i.test(version) &&
		version === pkg.version && version === plist.CFBundleShortVersionString, 'Invalid or inconsistent product version.');
	requireCheck(typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit) && (expectedCommit === undefined || commit === expectedCommit),
		'Missing, invalid or mismatched product commit.');

	executable(main);
	executable(runtime);
	run('/usr/bin/codesign', ['--verify', '--strict', '--all-architectures', '--', runtime]);
	run('/usr/bin/codesign', ['--verify', '--strict', '--deep', '--all-architectures', '--', root]);
	const details = run('/usr/bin/codesign', ['--display', '--verbose=3', '--arch', 'arm64', '--', root]);
	const codeHash = /^CDHash=([a-f0-9]{40})$/m.exec(details)?.[1];
	requireCheck(codeHash && details.split('\n').includes(`Identifier=${bundleId}`), 'Unexpected code signature identifier or CDHash.');
	return { commit, version, runtimeSha256: sha256(runtime), codeHash };
}

/** Refuse a live installation without reading command arguments or signalling any process. */
export function assertStopped(app: string): void {
	const root = rootPath(app);
	if (!lstatSync(root, { throwIfNoEntry: false })) {
		return;
	}
	const { main, runtime } = binaries(root);
	const prefixes = [root, realpathSync.native(root)].map(path => join(path, 'Contents/').normalize());
	const commands = run('/bin/ps', ['-axww', '-o', 'comm=']).normalize();
	requireCheck(commands.trim(), 'Could not determine whether Nyala Studio is running.');
	const running = commands.split('\n').some(command => prefixes.some(prefix => command.startsWith(prefix)));
	// comm is argv[0] on macOS. Check the binaries by file identity as well, in case a
	// launcher used an alias, a relative path or a custom process name.
	requireCheck(!running && !run('/usr/sbin/lsof', ['-nP', '-a', '-d', 'txt', '-Fp', '--', main, runtime]),
		'Quit Nyala Studio and its running helpers before replacing the application.');
}
