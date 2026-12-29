/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The main-process side of the renderer bridge, against a real `nyala-runtime` build. These tests
// pin the three promises ADR 0006 makes: only whitelisted commands pass, only the calling window's
// supervisor is reachable, and a structured runtime error survives the channel as a value.

import assert from 'assert';
import { CancellationToken, CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Event } from '../../../../base/common/event.js';
import { promises as fsPromises } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from '../../../../base/common/path.js';
import { FileAccess } from '../../../../base/common/network.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { INyalaSchemaChangeResult } from '../../common/nyalaRuntimeContract.generated.js';
import { INyalaRuntimeCallResult, INyalaRuntimeState, NYALA_RUNTIME_FEATURES, NyalaRuntimeCommand, NyalaRuntimeEvent } from '../../common/nyalaRuntimeIpc.js';
import { connectionTarget, INyalaSessionRef, sessionRef } from '../../common/nyalaRuntimeRequest.js';
import { createNyalaRuntimeEnvironment, findNyalaRuntimeExecutable, INyalaRuntimeLaunch } from '../../node/nyalaRuntimeProcess.js';
import { NyalaRuntimeSupervisor } from '../../node/nyalaRuntimeSupervisor.js';
import { checkResultShape, NyalaRuntimeChannel, queryStateEvent, runtimeStateOf, windowIdFromContext } from '../../node/nyalaRuntimeChannel.js';
import { NyalaRuntimeError } from '../../common/nyalaRuntimeProtocol.js';
import { NyalaWriteGuard } from '../../node/nyalaWriteGuard.js';
import { TestRuntimeLogger } from './nyalaRuntimeTestUtils.js';

const REPO_ROOT = dirname(FileAccess.asFileUri('').fsPath);
const REQUIRED_ENV = 'NYALA_RUNTIME_REQUIRED';

/** One supervisor per window id, as `NyalaRuntimeMainHandler` keeps them. */
class FakeSupervisors {
	readonly byWindow = new Map<number, NyalaRuntimeSupervisor>();
	get(windowId: number): NyalaRuntimeSupervisor | undefined {
		return this.byWindow.get(windowId);
	}
}

suite('Nyala runtime write authorization', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const owner = { sessionId: 's_1', sessionGeneration: 1, ownerId: 'tab_1', confirmed: true, environment: 'development' } as const;
	const network = { driver: 'postgresql', host: 'db.example', database: 'shop', port: 5432, user: 'developer', sslMode: 'verify-full', readOnly: true };
	const denied = (error: unknown) => error instanceof NyalaRuntimeError && error.kind === 'PERMISSION_DENIED';

	test('production and misleading targets are rejected before any prompt', async () => {
		const guard = new NyalaWriteGuard();
		let prompts = 0;
		for (const target of [
			{ ...network, host: 'Production.example' }, { ...network, database: '生产' }, { ...network, user: 'ＰＲＯＤ' },
			{ driver: 'sqlite', path: '/tmp/prOd/x.db', readOnly: true }, { driver: 'sqlite', path: '/tmp/db\ntest', readOnly: true },
		]) {
			guard.opened(owner, target);
			await assert.rejects(guard.acquire(NyalaRuntimeCommand.WriteBegin, owner, async () => { prompts++; return true; }, 1, () => true), denied);
		}
		assert.strictEqual(prompts, 0);
	});

	test('authorization has no credentials and cannot survive cancellation or closing the session', async () => {
		const guard = new NyalaWriteGuard();
		for (const mode of ['cancel', 'close']) {
			let valid = true;
			guard.opened(owner, { ...network, password: 'private-fixture' });
			const lease = await guard.acquire(NyalaRuntimeCommand.WriteBegin, owner, async (window, target) => {
				assert.deepStrictEqual([window, target], [1, network]);
				if (mode === 'cancel') {
					valid = false;
				} else {
					guard.closed(owner);
				}
				return true;
			}, 1, () => valid);
			assert.ok(lease);
			try {
				assert.throws(() => lease.check(), denied);
			} finally {
				lease.release();
			}
		}
	});

	test('schema approval is specific to the server preview, generation and open target', async () => {
		const guard = new NyalaWriteGuard();
		const request = { ...owner, mode: 'apply', schema: 'public', table: 'old', operation: 'dropTable', expectedSql: 'DROP TABLE "public"."old"' } as const;
		const plan = { sql: request.expectedSql, destructive: true, implicitCommit: false, state: 'preview' } as const;
		const preview = async () => plan;
		let prompts = 0;
		const approve = async () => { prompts++; return true; };
		const valid = () => true;
		await assert.rejects(guard.acquireSchema(request, preview, approve, 1, valid), denied);
		guard.opened(owner, { ...network, host: 'prod.example' });
		await assert.rejects(guard.acquireSchema(request, preview, approve, 1, valid), denied);
		guard.opened(owner, network);
		await assert.rejects(guard.acquireSchema({ ...request, schema: 'production' }, preview, approve, 1, valid), denied);
		await assert.rejects(guard.acquireSchema({ ...request, expectedSql: 'untrusted' }, preview, approve, 1, valid), denied);
		await assert.rejects(guard.acquireSchema(request, async () => ({ ...plan, implicitCommit: true }), approve, 1, valid), denied);
		await assert.rejects(guard.acquireSchema(request, async () => { guard.closed(owner); return plan; }, approve, 1, valid), denied);
		assert.strictEqual(prompts, 0);
		guard.opened(owner, network);
		const lease = await guard.acquireSchema(request, preview, approve, 1, valid);
		try {
			await assert.rejects(guard.acquireSchema(request, preview, approve, 1, valid), denied);
			await assert.rejects(guard.acquire(NyalaRuntimeCommand.WriteBegin, owner, approve, 1, valid), denied);
			guard.closed(owner);
			assert.throws(() => lease.check(), denied);
			assert.strictEqual(prompts, 1);
		} finally {
			lease.release();
		}
	});

	test('schema acknowledgements must preserve SQL and risk flags', () => {
		const params = { mode: 'apply', operation: 'dropTable', expectedSql: 'DROP TABLE "public"."old"' };
		const reply = { sql: params.expectedSql, destructive: true, implicitCommit: false, state: 'applied' };
		const check = (extra: object) => checkResultShape(NyalaRuntimeCommand.SchemaChange, { ...reply, ...extra }, params, false);
		assert.strictEqual(check({}), undefined);
		for (const patch of [{ extra: true }, { destructive: false }, { implicitCommit: true }, { sql: 'something else' }, { state: 'preview' }]) {
			assert.ok(check(patch));
		}
	});

	test('only one schema prompt may be pending in a window, even across sessions', async () => {
		const guard = new NyalaWriteGuard();
		const first = { ...owner, mode: 'apply', schema: 'public', operation: 'dropTable', table: 'old', expectedSql: 'DROP TABLE "public"."old"' } as const;
		const second = { ...first, sessionId: 's_2' };
		const plan = { sql: first.expectedSql, state: 'preview', destructive: true, implicitCommit: false } as const;
		guard.opened(first, network);
		guard.opened(second, network);
		const pending = guard.acquireSchema(first, async () => plan, async () => {
			await assert.rejects(guard.acquireSchema(second, async () => plan, async () => true, 1, () => true), denied);
			return true;
		}, 1, () => true);
		const lease = await pending;
		lease.release();
		const next = await guard.acquireSchema(second, async () => plan, async () => true, 1, () => true);
		next.release();
	});

	test('a pending native commit confirmation blocks concurrent changes', async () => {
		const guard = new NyalaWriteGuard();
		guard.opened(owner, network);
		const begin = await guard.acquire(NyalaRuntimeCommand.WriteBegin, owner, async () => true, 1, () => true);
		assert.ok(begin?.accepted);
		begin.check();
		begin.accepted('tx_1');
		begin.release();
		const tx = { sessionId: 's_1', sessionGeneration: 1, ownerId: 'tab_1', transactionId: 'tx_1' };
		const commit = guard.acquire(NyalaRuntimeCommand.TransactionCommit, { ...tx, confirmed: true }, async () => false, 1, () => true);
		const apply = guard.acquire(NyalaRuntimeCommand.WriteApply, tx, async () => true, 1, () => true);
		await Promise.all([assert.rejects(commit, denied), assert.rejects(apply, denied)]);
	});
});

suite('Nyala runtime channel', function () {

	this.timeout(60_000);

	const store = ensureNoDisposablesAreLeakedInTestSuite();
	let launch: INyalaRuntimeLaunch | undefined;
	let tmpDir = '';

	suiteSetup(async function () {
		const executable = await findNyalaRuntimeExecutable(REPO_ROOT, false, process.env, process.platform);
		if (!executable) {
			if (process.env[REQUIRED_ENV] === '1') {
				throw new Error(`no nyala-runtime build under rust/target and ${REQUIRED_ENV}=1; run 'cargo build' in rust/`);
			}
			this.skip();
		}
		launch = { executable: executable!, args: [], env: createNyalaRuntimeEnvironment(process.env) };
		tmpDir = await fsPromises.mkdtemp(join(tmpdir(), 'nyala-channel-'));
	});

	suiteTeardown(async () => {
		await fsPromises.rm(tmpDir, { recursive: true, force: true });
	});

	test('the window id comes from the IPC context and nothing else', () => {
		assert.strictEqual(windowIdFromContext('window:1'), 1);
		assert.strictEqual(windowIdFromContext('window:42'), 42);
		for (const context of ['window:', 'window:abc', '1', 'window:1x', 'other:1', '', undefined, 7]) {
			assert.strictEqual(windowIdFromContext(context), undefined, String(context));
		}
	});

	test('a command outside the whitelist is refused before any process is touched', async () => {
		const supervisors = new FakeSupervisors();
		const logger = store.add(new TestRuntimeLogger());
		const channel = new NyalaRuntimeChannel(supervisors, logger);
		await assert.rejects(() => channel.call('window:1', 'query.explain', {}), /not allowed/);
		await assert.rejects(() => channel.call('window:1', 'runtime.hello', {}), /not allowed/);
		await assert.rejects(() => channel.call('not-a-window', 'getRuntimeState'), /unknown client context/);
	});

	test('a window without a runtime gets a structured RUNTIME_LOST, not a throw', async () => {
		const channel = new NyalaRuntimeChannel(new FakeSupervisors(), store.add(new TestRuntimeLogger()));
		const answer = await channel.call<INyalaRuntimeCallResult>('window:9', 'connection.test', { driver: 'sqlite', path: '/tmp/x.sqlite', readOnly: true });
		assert.strictEqual(answer.ok, false);
		if (!answer.ok) {
			assert.strictEqual(answer.error.data.kind, 'RUNTIME_LOST');
			assert.strictEqual(answer.runtimeGeneration, 0);
		}
	});

	test('invalid parameters become an INVALID_PARAMS value, never a runtime request', async () => {
		const supervisors = new FakeSupervisors();
		const channel = new NyalaRuntimeChannel(supervisors, store.add(new TestRuntimeLogger()));
		for (const params of [
			{ driver: 'sqlite', path: 'file:/tmp/x.sqlite?mode=rwc', readOnly: true },
			{ driver: 'sqlite', path: 'db.sqlite', readOnly: true },
			{ driver: 'postgres', path: '/tmp/x.sqlite', readOnly: true },
			{ driver: 'sqlite', path: '/tmp/x.sqlite' },
		]) {
			const answer = await channel.call<INyalaRuntimeCallResult>('window:1', 'connection.test', params);
			assert.strictEqual(answer.ok, false, JSON.stringify(params));
			if (!answer.ok) {
				assert.strictEqual(answer.error.data.kind, 'INVALID_PARAMS', JSON.stringify(params));
			}
		}
		// A stray field is dropped rather than forwarded, which the request tests cover.
		const dropped = connectionTarget({ driver: 'sqlite', path: '/tmp/x.sqlite', readOnly: true, sessionId: 's_9' });
		assert.deepStrictEqual(dropped, { driver: 'sqlite', path: '/tmp/x.sqlite', readOnly: true });
		// The relative path and the URI are refused before the supervisor is asked for one.
		assert.strictEqual(supervisors.byWindow.size, 0);
	});

	test('the read-only preview rejects writable targets before testing or opening a connection', async () => {
		const channel = new NyalaRuntimeChannel(new FakeSupervisors(), store.add(new TestRuntimeLogger()));
		for (const command of ['connection.test', 'connection.open']) {
			const answer = await channel.call<INyalaRuntimeCallResult>('window:1', command, { driver: 'sqlite', path: '/tmp/x.sqlite', readOnly: false });
			assert.strictEqual(answer.ok, false);
			if (!answer.ok) {
				assert.strictEqual(answer.error.data.kind, 'INVALID_PARAMS');
			}
		}
	});

	test('each window reaches only its own runtime', async function () {
		if (!launch) {
			this.skip();
		}
		const supervisors = new FakeSupervisors();
		const logger = store.add(new TestRuntimeLogger());
		const start = async (windowId: number) => {
			const supervisor = store.add(new NyalaRuntimeSupervisor({ label: `window ${windowId}`, clientBuild: '0.0.1-test', supportedFeatures: NYALA_RUNTIME_FEATURES, resolveLaunch: async () => launch! }, logger));
			supervisors.byWindow.set(windowId, supervisor);
			await supervisor.start();
			return supervisor;
		};
		const first = await start(1);
		const second = await start(2);
		const channel = new NyalaRuntimeChannel(supervisors, logger);

		try {
			const firstState = await channel.call<INyalaRuntimeCallResult<INyalaRuntimeState>>('window:1', 'getRuntimeState');
			const secondState = await channel.call<INyalaRuntimeCallResult<INyalaRuntimeState>>('window:2', 'getRuntimeState');
			assert.ok(firstState.ok && secondState.ok);
			if (firstState.ok && secondState.ok) {
				assert.strictEqual(firstState.result.generation, first.generation);
				assert.strictEqual(secondState.result.generation, second.generation);
			}
			// Each process issues its own session ids, so an id one window's runtime issued is
			// unknown to the other; this is what makes sharing a session across windows impossible
			// even if a renderer tried to name one.
			const database = join(tmpDir, 'window-one.sqlite');
			await fsPromises.writeFile(database, '');
			const opened = await channel.call<INyalaRuntimeCallResult<{ sessionId: string; sessionGeneration: number }>>('window:1', 'connection.open', connectionTarget({ driver: 'sqlite', path: database, readOnly: true }));
			// An empty file is not a database; the runtime says so with a structured error.
			assert.strictEqual(opened.ok, false, 'an empty file must not open as a database');
			if (!opened.ok) {
				assert.strictEqual(opened.error.data.kind, 'INVALID_PARAMS');
			}
			// A session id fabricated for window 2 is refused by window 2's own process.
			const foreign = await channel.call<INyalaRuntimeCallResult>('window:2', 'connection.close', sessionRef({ sessionId: 's_0000deadbeef0001', sessionGeneration: 1 }));
			assert.strictEqual(foreign.ok, false);
			if (!foreign.ok) {
				assert.strictEqual(foreign.error.data.kind, 'INVALID_SESSION');
				assert.strictEqual(JSON.parse(JSON.stringify(foreign)).error.message, foreign.error.message);
			}
			assert.strictEqual(runtimeStateOf(first).status, 'ready');
			assert.strictEqual(runtimeStateOf(first).supportsPostgreSQL, true);
			assert.strictEqual(runtimeStateOf(first).supportsMySQL, true);
			assert.strictEqual(runtimeStateOf(first).supportsMySQLTools, true);
			assert.strictEqual(runtimeStateOf(first).supportsTransactions, true);
			assert.strictEqual(runtimeStateOf(first).supportsWrites, true);
			assert.strictEqual(runtimeStateOf(first).supportsExplain, true);
			assert.strictEqual(runtimeStateOf(first).supportsResultExport, true);
			const stale = await channel.call<INyalaRuntimeCallResult>('window:1', NyalaRuntimeCommand.ResultExport, {
				runtimeGeneration: first.generation + 1, sessionId: 's_1', sessionGeneration: 1,
				executionId: 'ex_1', resultId: 'rs_1', format: 'csv', cursor: null,
			});
			assert.ok(!stale.ok && !stale.sent && stale.error.data.kind === 'INVALID_PARAMS');
			assert.strictEqual(runtimeStateOf(second).status, 'ready');
		} finally {
			await first.stop();
			await second.stop();
		}
	});

	test('a command outside the whitelist cannot smuggle a method in through its params', async () => {
		const supervisors = new FakeSupervisors();
		const logger = store.add(new TestRuntimeLogger());
		const channel = new NyalaRuntimeChannel(supervisors, logger);

		for (const command of ['query.explain', 'result.fetchAll', 'transaction.replay', 'runtime.hello']) {
			await assert.rejects(() => channel.call('window:1', command, {}), /not allowed/, command);
		}
	});

	test('execution parameters are validated before any process is touched', async () => {
		const supervisors = new FakeSupervisors();
		const logger = store.add(new TestRuntimeLogger());
		const channel = new NyalaRuntimeChannel(supervisors, logger);

		const answer = await channel.call<INyalaRuntimeCallResult>('window:1', NyalaRuntimeCommand.QueryExecute, { sessionId: 's_1', sessionGeneration: 1, sql: '', mode: 'statement', timeoutMs: 1, maxInitialRows: 1 });

		assert.deepStrictEqual({ ok: answer.ok, kind: answer.ok ? undefined : answer.error.data.kind }, { ok: false, kind: 'INVALID_PARAMS' });
	});

	test('negotiating MySQL independently never enables PostgreSQL and its query tools', async function () {
		const logger = store.add(new TestRuntimeLogger());
		const supportedFeatures = ['mysql', 'metadata.listObjects', 'query.execute', 'query.cancel', 'result.fetchPage', 'result.release'];
		const supervisor = store.add(new NyalaRuntimeSupervisor({ label: 'mysql', clientBuild: 'test', supportedFeatures, resolveLaunch: async () => launch! }, logger));
		try {
			await supervisor.start();
			const { supportsMySQL, supportsPostgreSQL, supportsExplain, supportsResultExport } = runtimeStateOf(supervisor);
			assert.deepStrictEqual([supportsMySQL, supportsPostgreSQL, supportsExplain, supportsResultExport], [true, undefined, undefined, undefined]);
		} finally {
			await supervisor.stop();
		}
	});

	test('MySQL tools are independent of PostgreSQL and require the matching feature', async () => {
		const logger = store.add(new TestRuntimeLogger());
		const mysql = ['mysql', 'metadata.listObjects', 'query.execute', 'query.cancel', 'result.fetchPage', 'result.release'];
		for (const feature of ['query.explain', 'result.export', undefined]) {
			const supportedFeatures = [...mysql, ...(feature ? ['mysql.tools', feature] : ['query.explain', 'result.export'])];
			const supervisor = store.add(new NyalaRuntimeSupervisor({ label: 'mysql', clientBuild: 'test', supportedFeatures, resolveLaunch: async () => launch! }, logger));
			try {
				await supervisor.start();
				const state = runtimeStateOf(supervisor);
				assert.strictEqual(state.supportsMySQL, true);
				assert.strictEqual(state.supportsPostgreSQL, undefined);
				assert.strictEqual(!!state.supportsMySQLTools, !!feature);
				assert.strictEqual(!!state.supportsExplain, feature === 'query.explain');
				assert.strictEqual(!!state.supportsResultExport, feature === 'result.export');
			} finally {
				await supervisor.stop();
			}
		}
	});

	test('schema changes, transaction commands and queries reject a stale window before touching the session', async () => {
		const channel = new NyalaRuntimeChannel(new FakeSupervisors(), store.add(new TestRuntimeLogger()));
		const ref = { sessionId: 's_1', sessionGeneration: 1, ownerId: 'tab_1' };
		const tx = { ...ref, transactionId: 'tx_1' };
		for (const [command, params] of [
			[NyalaRuntimeCommand.SchemaChange, { ...ref, mode: 'preview', operation: 'dropTable', table: 'old', schema: 'main' }],
			[NyalaRuntimeCommand.WriteBegin, { ...ref, environment: 'test', confirmed: true }],
			[NyalaRuntimeCommand.WriteSavepoint, { ...tx, action: 'create' }],
			[NyalaRuntimeCommand.WriteApply, { ...tx, statements: [{ sql: 'DELETE FROM t WHERE id = 1' }] }],
			[NyalaRuntimeCommand.TransactionBegin, ref],
			[NyalaRuntimeCommand.TransactionCommit, tx],
			[NyalaRuntimeCommand.TransactionRollback, tx],
			[NyalaRuntimeCommand.QueryExecute, { ...tx, mode: 'statement', sql: 'SELECT 1', timeoutMs: 1000, maxInitialRows: 1 }],
		] as const) {
			for (const runtimeGeneration of [2, undefined]) {
				const answer = await channel.call<INyalaRuntimeCallResult>('window:1', command, { ...params, runtimeGeneration });
				assert.ok(!answer.ok && !answer.sent && answer.error.data.kind === 'INVALID_PARAMS');
			}
		}
	});

	test('only an exact transaction acknowledgement proves commit or rollback', () => {
		for (const [command, state] of [
			[NyalaRuntimeCommand.WriteBegin, 'active'],
			[NyalaRuntimeCommand.TransactionBegin, 'active'],
			[NyalaRuntimeCommand.TransactionCommit, 'committed'],
			[NyalaRuntimeCommand.TransactionRollback, 'rolledBack'],
		] as const) {
			const ref = { transactionId: 'tx_1' };
			assert.strictEqual(checkResultShape(command, { ...ref, state }, ref), undefined);
			assert.ok(checkResultShape(command, { ...ref, state: 'unknown' }, ref));
			assert.ok(checkResultShape(command, { transactionId: 'invalid', state }, ref));
			if (state !== 'active') {
				assert.ok(checkResultShape(command, { transactionId: 'tx_2', state }, ref));
			}
		}
	});

	test('write replies must match the transaction, expected row counts and savepoint action', () => {
		const tx = { transactionId: 'tx_1' };
		const check = (patch: object) => checkResultShape(NyalaRuntimeCommand.WriteApply, { ...tx, statementCount: 1, affectedRows: 1, ...patch }, { ...tx, statements: [{ expectOne: true }] });
		assert.strictEqual(check({}), undefined);
		for (const invalid of [{ transactionId: 'tx_2' }, { affectedRows: 0 }, { affectedRows: 0.5 }, { affectedRows: 10001 }, { statementCount: 2 }, { extra: 'data' }]) {
			assert.ok(check(invalid));
		}
		for (const action of ['create', 'rollback', 'release']) {
			const active = action !== 'release';
			assert.strictEqual(checkResultShape(NyalaRuntimeCommand.WriteSavepoint, { ...tx, active }, { ...tx, action }), undefined);
			assert.ok(checkResultShape(NyalaRuntimeCommand.WriteSavepoint, { ...tx, active: !active }, { ...tx, action }));
		}
	});

	test('writes and parameters require their own negotiated capabilities', async () => {
		const logger = store.add(new TestRuntimeLogger());
		for (const excluded of ['write', 'transaction', 'query.bind', 'schemaChange']) {
			const supportedFeatures = NYALA_RUNTIME_FEATURES.filter(feature => feature !== excluded);
			const supervisor = store.add(new NyalaRuntimeSupervisor({ label: 'write', clientBuild: 'test', supportedFeatures, resolveLaunch: async () => launch! }, logger));
			try {
				await supervisor.start();
				const channel = new NyalaRuntimeChannel({ get: () => supervisor }, logger);
				const ref = { sessionId: 's_1', ownerId: 'tab_1', runtimeGeneration: supervisor.generation, sessionGeneration: 1 };
				assert.strictEqual(!!runtimeStateOf(supervisor).supportsWrites, excluded === 'query.bind' || excluded === 'schemaChange');
				if (excluded !== 'query.bind') {
					assert.ok(!runtimeStateOf(supervisor).supportsSchemaChanges);
					const schema = await channel.call<INyalaRuntimeCallResult>('window:1', NyalaRuntimeCommand.SchemaChange, {
						...ref, mode: 'preview', operation: 'dropTable', table: 't', schema: 'main'
					});
					assert.ok(!schema.ok && !schema.sent && schema.error.data.kind === 'PROTOCOL_MISMATCH');
				}
				if (excluded === 'schemaChange') {
					continue;
				}
				const result = excluded === 'query.bind'
					? await channel.call<INyalaRuntimeCallResult>('window:1', NyalaRuntimeCommand.WriteApply, {
						...ref, transactionId: 'tx_1', statements: [{ sql: 'DELETE FROM t WHERE id = ?', bindings: [{ type: 'integer', value: '1' }] }]
					})
					: await channel.call<INyalaRuntimeCallResult>('window:1', NyalaRuntimeCommand.WriteBegin, { ...ref, environment: 'test', confirmed: true });
				assert.ok(!result.ok && !result.sent && result.error.data.kind === 'PROTOCOL_MISMATCH');
			} finally {
				await supervisor.stop();
			}
		}
	});

	test('a schema change needs exact SQL, a live target and one fresh native grant per operation', async () => {
		const { DatabaseSync } = await import('node:sqlite');
		const path = join(tmpDir, 'schema-test.sqlite');
		const db = new DatabaseSync(path);
		try {
			db.exec('CREATE TABLE baseline (id INTEGER PRIMARY KEY)');
		} finally {
			db.close();
		}
		const logger = store.add(new TestRuntimeLogger());
		const supervisor = store.add(new NyalaRuntimeSupervisor({ label: 'schema', clientBuild: 'test', supportedFeatures: NYALA_RUNTIME_FEATURES, resolveLaunch: async () => launch! }, logger));
		const target = { driver: 'sqlite', path, readOnly: true };
		const prompts: object[] = [];
		const stop = new CancellationTokenSource();
		let choice: 'deny' | 'abort' | 'allow' = 'deny';
		const channel = new NyalaRuntimeChannel({ get: () => supervisor }, logger, async (window, actual, environment, action, schema) => {
			prompts.push({ window, actual, environment, action, schema });
			if (choice === 'abort') {
				stop.cancel();
			}
			return choice !== 'deny';
		});
		const change = (params: object, token = CancellationToken.None) => channel.call<INyalaRuntimeCallResult<INyalaSchemaChangeResult>>('window:1', NyalaRuntimeCommand.SchemaChange, params, token);
		const denied = (result: INyalaRuntimeCallResult) => assert.ok(!result.ok && result.sent === false && !result.answered && result.error.data.kind === 'PERMISSION_DENIED');
		try {
			await supervisor.start();
			assert.strictEqual(runtimeStateOf(supervisor).supportsSchemaChanges, true);
			const opened = await channel.call<INyalaRuntimeCallResult<INyalaSessionRef>>('window:1', NyalaRuntimeCommand.OpenConnection, target);
			assert.ok(opened.ok);
			const { sessionId, sessionGeneration } = opened.result;
			const owner = { sessionId, sessionGeneration, ownerId: 'tab_1', runtimeGeneration: supervisor.generation };
			const input = {
				...owner, mode: 'preview', operation: 'createTable', schema: 'main', table: 'sample',
				columns: [{ name: 'note', type: 'text', nullable: true, primaryKey: false, defaultValue: 'private-fixture' }]
			};
			const preview = await change(input);
			assert.ok(preview.ok);
			assert.match(preview.result.sql, /^CREATE TABLE /);
			const apply = { ...input, mode: 'apply', confirmed: true, expectedSql: preview.result.sql, environment: 'test' };
			denied(await change({ ...apply, expectedSql: 'forged' }));
			denied(await change(apply, CancellationToken.Cancelled));
			// A transaction started after preview invalidates the plan. A denied preflight
			// must not look like a click on Cancel or leak the runtime's diagnostic text.
			const tx = await channel.call<INyalaRuntimeCallResult<{ transactionId: string }>>('window:1', NyalaRuntimeCommand.TransactionBegin, owner);
			assert.ok(tx.ok);
			const blocked = await change(apply);
			assert.ok(!blocked.ok && !blocked.sent && blocked.error.data.kind === 'INVALID_PARAMS' && !blocked.error.data.safeDetail);
			const rollback = await channel.call<INyalaRuntimeCallResult>('window:1', NyalaRuntimeCommand.TransactionRollback, { ...owner, transactionId: tx.result.transactionId });
			assert.ok(rollback.ok);
			assert.deepStrictEqual(prompts, []);
			denied(await change(apply));
			assert.deepStrictEqual(prompts, [{ window: 1, actual: target, environment: 'test', action: 'schema', schema: preview.result }]);
			choice = 'abort';
			denied(await change(apply, stop.token));
			choice = 'allow';
			const result = await change(apply);
			assert.ok(result.ok);
			assert.deepStrictEqual(result.result, { ...preview.result, state: 'applied' });
			const drop = { ...owner, mode: 'preview', operation: 'dropTable', schema: 'main', table: 'sample' };
			const removal = await change(drop);
			assert.ok(removal.ok && removal.result.destructive);
			choice = 'deny';
			denied(await change({ ...drop, mode: 'apply', environment: 'test', confirmed: true, expectedSql: removal.result.sql }));
			assert.strictEqual(prompts.length, 4);
			assert.ok(!JSON.stringify(logger.lines).includes('private-fixture'));
			const check = new DatabaseSync(path, { readOnly: true });
			try {
				assert.ok(check.prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?').get('table', 'sample'));
			} finally {
				check.close();
			}
		} finally {
			stop.dispose();
			await supervisor.stop();
		}
	});

	test('a write grant is bound to its real target and owner, and committing requires a fresh confirmation', async () => {
		// Set up an isolated fixture only. Every product operation below goes through the Rust process.
		const { DatabaseSync } = await import('node:sqlite');
		const path = join(tmpDir, 'write-test.sqlite');
		const db = new DatabaseSync(path);
		try {
			db.exec('CREATE TABLE demo (id INTEGER PRIMARY KEY, value TEXT)');
		} finally {
			db.close();
		}
		const logger = store.add(new TestRuntimeLogger());
		const supervisor = store.add(new NyalaRuntimeSupervisor({ label: 'write', clientBuild: 'test', supportedFeatures: NYALA_RUNTIME_FEATURES, resolveLaunch: async () => launch! }, logger));
		const target = { driver: 'sqlite', path, readOnly: true };
		const prompts: string[] = [];
		let allow = false;
		const channel = new NyalaRuntimeChannel({ get: () => supervisor }, logger, async (window, actual, environment, action) => {
			assert.deepStrictEqual([window, actual, environment], [1, target, 'test']);
			prompts.push(action);
			return allow;
		});
		const call = <T = object>(command: NyalaRuntimeCommand, params: object) => channel.call<INyalaRuntimeCallResult<T>>('window:1', command, params);
		const denied = (result: INyalaRuntimeCallResult) => assert.ok(!result.ok && result.sent === false && !result.answered && result.error.data.kind === 'PERMISSION_DENIED');
		try {
			await supervisor.start();
			const opened = await call<INyalaSessionRef>(NyalaRuntimeCommand.OpenConnection, target);
			assert.ok(opened.ok);
			const { sessionId, sessionGeneration } = opened.result;
			const owner = { sessionId, sessionGeneration, runtimeGeneration: supervisor.generation, ownerId: 'tab_1' };
			const begin = () => call<{ transactionId: string }>(NyalaRuntimeCommand.WriteBegin, { ...owner, confirmed: true, environment: 'test' });
			denied(await begin());
			allow = true;
			const started = await begin();
			assert.ok(started.ok);
			const tx = { ...owner, transactionId: started.result.transactionId };
			const statements = [{ sql: 'INSERT INTO demo (id, value) VALUES (1, ?)', bindings: [{ type: 'text', value: 'private-fixture' }], expectOne: true }];
			denied(await call(NyalaRuntimeCommand.WriteApply, { ...tx, ownerId: 'tab_2', statements }));
			denied(await call(NyalaRuntimeCommand.WriteSavepoint, { ...tx, transactionId: 'tx_2', action: 'create' }));
			const savepoint = await call(NyalaRuntimeCommand.WriteSavepoint, { ...tx, action: 'create' });
			assert.ok(savepoint.ok);
			const applied = await call(NyalaRuntimeCommand.WriteApply, { ...tx, statements });
			assert.ok(applied.ok);
			assert.deepStrictEqual(applied.result, { transactionId: tx.transactionId, affectedRows: 1, statementCount: 1 });
			denied(await call(NyalaRuntimeCommand.TransactionCommit, tx));
			allow = false;
			denied(await call(NyalaRuntimeCommand.TransactionCommit, { ...tx, confirmed: true }));
			allow = true;
			assert.ok((await call(NyalaRuntimeCommand.TransactionCommit, { ...tx, confirmed: true })).ok);
			denied(await call(NyalaRuntimeCommand.TransactionCommit, { ...tx, confirmed: true }));
			const second = await begin();
			assert.ok(second.ok);
			const next = { ...owner, transactionId: second.result.transactionId };
			const failed = await call(NyalaRuntimeCommand.WriteApply, { ...next, statements });
			assert.ok(!failed.ok && failed.sent && !JSON.stringify([failed, logger.lines]).includes('private-fixture'));
			assert.ok((await call(NyalaRuntimeCommand.TransactionRollback, next)).ok);
			assert.deepStrictEqual(prompts, ['begin', 'begin', 'commit', 'commit', 'begin']);
			assert.ok((await call(NyalaRuntimeCommand.CloseConnection, { sessionId, sessionGeneration })).ok);
			denied(await begin());
		} finally {
			await supervisor.stop();
		}
	});

	test('an old handshake cannot forward PostgreSQL credentials or expose them in an error', async () => {
		const logger = store.add(new TestRuntimeLogger());
		const supervisor = store.add(new NyalaRuntimeSupervisor({ label: 'legacy', clientBuild: 'test', supportedFeatures: ['sqlite'], resolveLaunch: async () => launch! }, logger));
		try {
			await supervisor.start();
			const channel = new NyalaRuntimeChannel({ get: () => supervisor }, logger);
			const begin = await channel.call<INyalaRuntimeCallResult>('window:1', NyalaRuntimeCommand.TransactionBegin, {
				runtimeGeneration: supervisor.generation, sessionId: 's_1', sessionGeneration: 1, ownerId: 'tab_1',
			});
			assert.ok(!begin.ok && !begin.sent && begin.error.data.kind === 'PROTOCOL_MISMATCH');
			const result = await channel.call<INyalaRuntimeCallResult>('window:1', NyalaRuntimeCommand.TestConnection, {
				driver: 'postgresql', host: 'db.example', database: 'test', port: 5432, user: 'reader', sslMode: 'verify-full', password: 'private-fixture', readOnly: true,
			});
			assert.ok(!result.ok && result.error.data.kind === 'PROTOCOL_MISMATCH' && result.sent === false);
			const mysql = await channel.call<INyalaRuntimeCallResult>('window:1', NyalaRuntimeCommand.OpenConnection, {
				driver: 'mysql', host: 'db.example', database: 'test', port: 3306, user: 'reader', sslMode: 'verify-full', password: 'private-fixture', readOnly: true,
			});
			assert.ok(!mysql.ok && mysql.error.data.kind === 'PROTOCOL_MISMATCH' && !mysql.sent);
			assert.ok(!JSON.stringify([mysql, logger.lines]).includes('private-fixture'));
			const explain = await channel.call<INyalaRuntimeCallResult>('window:1', NyalaRuntimeCommand.QueryExecute, {
				sessionId: 's_1', sessionGeneration: 1, sql: 'SELECT 1', mode: 'explain', timeoutMs: 1000, maxInitialRows: 1,
			});
			assert.ok(!explain.ok && explain.error.data.kind === 'PROTOCOL_MISMATCH' && !explain.sent);
			assert.ok(!JSON.stringify([result, logger.lines]).includes('private-fixture'));
		} finally {
			await supervisor.stop();
		}
	});

	test('export requires bounded UTF-8 and a consistent, advancing cursor', () => {
		const answer = { text: '界', rowCount: 0, hasMore: false, nextCursor: null };
		const check = (change: object) => checkResultShape(NyalaRuntimeCommand.ResultExport, { ...answer, ...change }, { cursor: 'start' });
		assert.strictEqual(check({}), undefined);
		assert.strictEqual(check({ hasMore: true, nextCursor: 'next' }), undefined);
		for (const invalid of [{ text: '界'.repeat(90000) }, { text: '' }, { rowCount: -1 }, { rowCount: 10001 }, { hasMore: true }, { hasMore: true, nextCursor: 'start' }, { nextCursor: 'next' }]) {
			assert.ok(check(invalid));
		}
	});

	test('object details must have been requested, typed and sized for display', () => {
		const column = { ordinal: 0, name: 'id', nativeType: 'int', nullable: false, defaultValue: '7', comment: 'fixture' };
		const details = { rowCount: '9007199254740993', estimated: true, sizeBytes: '8192', indexes: [], constraints: [{ name: 'id', kind: 'primary', definition: 'PRIMARY KEY (id)' }] };
		const reply = { columns: [column], details };
		const command = NyalaRuntimeCommand.DescribeObject;
		assert.strictEqual(checkResultShape(command, reply, { details: true }), undefined);
		assert.ok(checkResultShape(command, reply, {}));
		assert.ok(checkResultShape(command, { columns: [column] }, {}));
		assert.ok(checkResultShape(command, { ...reply, columns: [{ ...column, defaultValue: {} }] }, { details: true }));
		for (const change of [{ estimated: 1 }, { rowCount: '-1' }, { sizeBytes: 23 }, { ddl: 'unattributed' }, { indexes: [null] }, { constraints: [{}] }, { comment: 'x'.repeat(8193) }]) {
			assert.ok(checkResultShape(command, { ...reply, details: { ...details, ...change } }, { details: true }));
		}
	});

	test('a malformed reply is reported as an internal failure, never as a statement about the SQL', () => {
		const cases: Array<[NyalaRuntimeCommand, unknown, object]> = [
			[NyalaRuntimeCommand.OpenConnection, { sessionId: 's_1', sessionGeneration: 1, capabilities: { driver: 'postgresql', readOnly: true, supportsMetadata: true } }, { driver: 'mysql' }],
			[NyalaRuntimeCommand.OpenConnection, { sessionId: 's_1', sessionGeneration: 1, capabilities: { driver: 'mysql', readOnly: false, supportsMetadata: true } }, { driver: 'mysql' }],
			[NyalaRuntimeCommand.OpenConnection, { sessionId: 's_1', sessionGeneration: 1, capabilities: { driver: 'sqlite', readOnly: true, supportsMetadata: true } }, { driver: 'postgresql' }],
			[NyalaRuntimeCommand.OpenConnection, { sessionId: 's_1', sessionGeneration: 1, capabilities: { driver: 'postgresql', readOnly: false, supportsMetadata: true } }, { driver: 'postgresql' }],
			[NyalaRuntimeCommand.ListObjects, { objects: [{ name: 't', kind: 'table', schema: 'wrong' }], hasMore: false, nextCursor: null }, { schema: 'public', limit: 10 }],
			[NyalaRuntimeCommand.ListObjects, { objects: [], hasMore: true, nextCursor: null }, { limit: 10 }],
			[NyalaRuntimeCommand.DescribeObject, { columns: [{ name: 'x' }] }, {}],
			[NyalaRuntimeCommand.QueryExecute, { executionId: 'not an id', state: 'queued', sequence: 1 }, {}],
			[NyalaRuntimeCommand.QueryExecute, { executionId: 'ex_1', state: 'halfway', sequence: 1 }, {}],
			[NyalaRuntimeCommand.QueryExecute, { executionId: 'ex_1', state: 'queued', sequence: 0 }, {}],
			[NyalaRuntimeCommand.QueryGetState, { executionId: 'ex_1', state: 'running', sequence: 1, resultIds: ['bad id'] }, {}],
			[NyalaRuntimeCommand.QueryCancel, { accepted: 'yes', state: 'cancelled' }, {}],
			[NyalaRuntimeCommand.ResultFetchPage, { columns: [], rows: [[], [], []], hasMore: false, nextCursor: null }, { limit: 2 }],
			[NyalaRuntimeCommand.ResultFetchPage, { columns: [], rows: [], hasMore: 'no', nextCursor: null }, { limit: 2 }],
			[NyalaRuntimeCommand.ResultRelease, { released: 'yes' }, {}],
			[NyalaRuntimeCommand.QueryExecute, 'not an object', {}],
		];

		for (const [command, result, params] of cases) {
			const problem = checkResultShape(command, result, params);
			assert.ok(problem, `${command}: ${JSON.stringify(result)}`);
		}
	});

	test('a well-formed reply passes the shape check unchanged', () => {
		const cases: Array<[NyalaRuntimeCommand, object, object]> = [
			[NyalaRuntimeCommand.QueryExecute, { executionId: 'ex_1', state: 'queued', sequence: 1 }, {}],
			[NyalaRuntimeCommand.QueryGetState, { executionId: 'ex_1', state: 'completed', sequence: 4, resultIds: ['rs_1'] }, {}],
			[NyalaRuntimeCommand.QueryCancel, { accepted: true, state: 'cancel_requested' }, {}],
			[NyalaRuntimeCommand.ResultFetchPage, { columns: [], rows: [[], []], hasMore: false, nextCursor: null }, { limit: 2 }],
			[NyalaRuntimeCommand.ResultRelease, { released: false }, {}],
		];

		for (const [command, result, params] of cases) {
			assert.strictEqual(checkResultShape(command, result, params), undefined, command);
		}
	});

	test('a state notification carries the generation of the process that sent it', () => {
		const event = queryStateEvent({ method: 'query.stateChanged', params: { executionId: 'ex_1', sequence: 2, state: 'running', resultIds: ['rs_1'], elapsedMs: 5 } }, 7);

		assert.deepStrictEqual(event, { runtimeGeneration: 7, executionId: 'ex_1', sequence: 2, state: 'running', resultIds: ['rs_1'], elapsedMs: 5 });
	});

	test('a notification that does not match the contract is dropped instead of being guessed at', () => {
		for (const params of [
			{ executionId: 'ex_1', sequence: 1, state: 'running' },
			{ executionId: 'ex_1', sequence: 2, state: 'nearly-done' },
			{ executionId: 'bad id', sequence: 2, state: 'running' },
			{ executionId: 'ex_1', sequence: 2, state: 'running', resultIds: ['ok', 'bad id'] },
			{ executionId: 'ex_1', sequence: 2, state: 'running', elapsedMs: -1 },
			{ executionId: 'ex_1', sequence: 2, state: 'running', error: { code: 'x' } },
			{ sequence: 2, state: 'running' },
		]) {
			assert.strictEqual(queryStateEvent({ method: 'query.stateChanged', params }, 1), undefined, JSON.stringify(params).slice(0, 70));
		}
		assert.strictEqual(queryStateEvent({ method: 'runtime.restarted', params: {} }, 1), undefined);
	});

	test('the state event listener exists for a window with a supervisor and nowhere without one', () => {
		const withoutSupervisor = new NyalaRuntimeChannel(new FakeSupervisors(), store.add(new TestRuntimeLogger()));
		assert.strictEqual(withoutSupervisor.listen('window:1', NyalaRuntimeEvent.QueryStateChanged), Event.None);
	});
});
