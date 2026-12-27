/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import * as sinon from 'sinon';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../../base/common/errors.js';
import { Schemas } from '../../../../../base/common/network.js';
import { isWindows } from '../../../../../base/common/platform.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IEnvironmentService } from '../../../../../platform/environment/common/environment.js';
import { FileService } from '../../../../../platform/files/common/fileService.js';
import { createInMemoryFileService } from '../../../../../platform/files/test/common/inMemoryFileService.js';
import { NyalaAssistantGrant } from '../../query/browser/nyalaAssistantGrant.js';
import { INyalaAssistantRequest } from '../../query/common/nyalaAssistant.js';

suite('Nyala assistant grants', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const request: INyalaAssistantRequest = {
		task: 'generate', dialect: 'sqlite', question: 'Count matching orders',
		evidence: [{ id: 'E1', kind: 'schema', text: 'private_orders' }]
	};
	const proposal = { summary: 'Count all rows.', citations: ['E1'], risks: 'Check the filter.', sql: 'SELECT COUNT(*) FROM private_orders' };
	const environment = new class extends mock<IEnvironmentService>() {
		override cacheHome = URI.file(isWindows ? 'c:\\App Data\\Cache' : '/App Data/Cache');
		readonly appBundleRoot = isWindows ? 'c:\\Nyala Studio' : '/Nyala Studio.app/Contents';
	};
	const runtime = URI.file(environment.appBundleRoot + (isWindows ? '\\nyala-runtime.exe' : '/MacOS/nyala-runtime'));
	const grants = URI.joinPath(environment.cacheHome, 'nyala-assistant');
	let files: FileService;
	let grant: NyalaAssistantGrant;
	let sandbox: sinon.SinonSandbox;

	setup(async () => {
		sandbox = sinon.createSandbox();
		files = createInMemoryFileService(store, Schemas.file);
		await files.createFile(runtime);
		grant = new NyalaAssistantGrant(request, environment, files);
	});

	teardown(() => sandbox.restore());

	async function issue() {
		const command = await grant.issue();
		const { children } = await files.resolve(grants);
		assert.strictEqual(children?.length, 1);
		const entry = children?.[0];
		assert.ok(entry?.isDirectory);
		const directory = entry.resource;
		const snapshot = URI.joinPath(directory, 'request.json');
		const response = URI.joinPath(directory, 'response.json');
		const reply = VSBuffer.fromString(JSON.stringify({ version: 1, id: entry.name, ...proposal }));
		return { command, directory, id: entry.name, snapshot, response, reply };
	}

	test('writes exactly one approved snapshot, keeps its contents off the command line and accepts a matching reply', async () => {
		const { command, directory, id, snapshot, response, reply } = await issue();
		const contents = (await files.readFile(snapshot)).value.toString();
		assert.deepStrictEqual(JSON.parse(contents), { version: 1, id, expiresAt: grant.expiresAt, ...request });
		assert.ok(command.includes(id) && command.includes('nyala-runtime') && command.includes('request.json'));
		assert.ok(!command.includes(request.question) && !command.includes(request.evidence[0].text));
		await assert.rejects(grant.issue());
		assert.strictEqual(await grant.read(CancellationToken.None), undefined);
		await files.createFile(response, reply);
		await assert.rejects(grant.read(CancellationToken.Cancelled), isCancellationError);
		assert.deepStrictEqual(await grant.read(CancellationToken.None), proposal);
		await grant.revoke();
		assert.strictEqual(await files.exists(directory), false);
		assert.strictEqual(await grant.read(CancellationToken.None), undefined);
		await assert.rejects(grant.issue());
	});

	test('missing runtime and pre-issuance revocation leave no grant on disk', async () => {
		await files.del(runtime);
		await assert.rejects(grant.issue());
		await files.createFile(runtime);
		await grant.revoke();
		await assert.rejects(grant.issue());
		assert.strictEqual(await files.exists(grants), false);
	});

	test('revocation succeeds when the grant directory has already been removed', async () => {
		const { directory } = await issue();
		await files.del(directory, { recursive: true });
		await grant.revoke();
		assert.strictEqual((await files.resolve(grants)).children?.length, 0);
	});

	test('revocation reports a transient stat failure if the snapshot still exists', async () => {
		const { snapshot } = await issue();
		const provider = files.getProvider(Schemas.file);
		assert.ok(provider);
		sandbox.stub(provider, 'stat').callThrough().onFirstCall().rejects(new Error('stat unavailable'));
		await assert.rejects(grant.revoke());
		assert.ok(await files.exists(snapshot));
	});

	test('revocation reports a persistent failure to verify removal', async () => {
		await issue();
		const provider = files.getProvider(Schemas.file);
		assert.ok(provider);
		sandbox.stub(provider, 'stat').rejects(new Error('stat unavailable'));
		await assert.rejects(grant.revoke(), /stat unavailable/);
	});

	test('revocation propagates a failed delete while the grant remains on disk', async () => {
		const { snapshot } = await issue();
		const provider = files.getProvider(Schemas.file);
		assert.ok(provider);
		sandbox.stub(provider, 'delete').rejects(new Error('delete failed'));
		await assert.rejects(grant.revoke(), /delete failed/);
		assert.ok(await files.exists(snapshot));
	});

	test('rejects a different grant ID, invalid citations and changes to the approved bytes', async () => {
		const { id, response, snapshot, reply } = await issue();
		for (const change of [{ id: 'different' }, { citations: ['E2'] }]) {
			await files.writeFile(response, VSBuffer.fromString(JSON.stringify({ version: 1, id, ...proposal, ...change })));
			await assert.rejects(grant.read(CancellationToken.None));
		}
		await files.writeFile(response, reply);
		const original = (await files.readFile(snapshot)).value.toString();
		await files.writeFile(snapshot, VSBuffer.fromString(original + ' '));
		await assert.rejects(grant.read(CancellationToken.None));
		await grant.revoke();
	});

	test('rejects oversized files and symbolic links before reading their contents', async () => {
		const { response, snapshot, reply } = await issue();
		await files.createFile(response, VSBuffer.alloc(32769));
		const reads = sandbox.spy(files, 'readFile');
		await assert.rejects(grant.read(CancellationToken.None));
		assert.strictEqual(reads.callCount, 0);
		await files.writeFile(response, reply);
		const stat = files.stat.bind(files);
		let linked = response;
		sandbox.stub(files, 'stat').callsFake(async resource => ({
			...await stat(resource), isSymbolicLink: resource.path === linked.path
		}));
		await assert.rejects(grant.read(CancellationToken.None));
		assert.strictEqual(reads.callCount, 0);
		linked = snapshot;
		await assert.rejects(grant.read(CancellationToken.None));
		assert.strictEqual(reads.callCount, 1);
		assert.strictEqual(reads.firstCall.args[0].path, response.path);
		await grant.revoke();
	});

	test('expiry closes access even before a scheduled cleanup runs', async () => {
		const { response, reply } = await issue();
		await files.createFile(response, reply);
		const unissued = new NyalaAssistantGrant(request, environment, files);
		const now = sandbox.stub(Date, 'now').returns(grant.expiresAt - 1);
		assert.deepStrictEqual(await grant.read(CancellationToken.None), proposal);
		now.returns(grant.expiresAt);
		assert.strictEqual(await grant.read(CancellationToken.None), undefined);
		now.returns(unissued.expiresAt);
		await assert.rejects(unissued.issue());
		assert.strictEqual((await files.resolve(grants)).children?.length, 1);
		await grant.revoke();
	});

	for (const action of ['cancel', 'expire', 'revoke']) {
		test(action + ' during the final file read cannot return a proposal', async () => {
			const { snapshot, response, reply } = await issue();
			await files.createFile(response, reply);
			const source = store.add(new CancellationTokenSource());
			const started = new DeferredPromise<void>();
			const release = new DeferredPromise<void>();
			const read = files.readFile.bind(files);
			sandbox.stub(files, 'readFile').callsFake(async (...args) => {
				const content = await read(...args);
				if (args[0].path === snapshot.path) {
					await started.complete();
					await release.p;
				}
				return content;
			});
			const pending = grant.read(source.token);
			await started.p;
			if (action === 'cancel') {
				source.cancel();
			} else if (action === 'expire') {
				sandbox.stub(Date, 'now').returns(grant.expiresAt);
			} else {
				await grant.revoke();
			}
			await release.complete();
			if (action === 'cancel') {
				await assert.rejects(pending, isCancellationError);
			} else {
				await assert.rejects(pending);
			}
			await grant.revoke();
		});
	}

	test('concurrent revocations wait for an in-flight write and delete only their own directory once', async () => {
		const sibling = new NyalaAssistantGrant(request, environment, files);
		await sibling.issue();
		const started = new DeferredPromise<void>();
		const release = new DeferredPromise<void>();
		const create = files.createFile.bind(files);
		const deletes = sandbox.spy(files, 'del');
		sandbox.stub(files, 'createFile').callsFake(async (...args) => {
			await started.complete();
			await release.p;
			return create(...args);
		});
		const issuing = assert.rejects(grant.issue());
		await started.p;
		const cleanup = Promise.all([grant.revoke(), grant.revoke()]);
		await release.complete();
		await Promise.all([issuing, cleanup]);
		assert.strictEqual(deletes.callCount, 1);
		const children = (await files.resolve(grants)).children;
		assert.strictEqual(children?.length, 1);
		assert.ok(children && await files.exists(URI.joinPath(children[0].resource, 'request.json')));
		await sibling.revoke();
		assert.strictEqual((await files.resolve(grants)).children?.length, 0);
	});

	test('a rejected snapshot write can still be cleaned up', async () => {
		sandbox.stub(files, 'createFile').rejects(new Error('write failed'));
		await assert.rejects(grant.issue(), /write failed/);
		await grant.revoke();
		assert.strictEqual((await files.resolve(grants)).children?.length, 0);
	});
});
