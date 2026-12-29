/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// N-203 execution service. Every test drives the real service with a fake bridge, so the ordering
// rules are checked as code rather than as timing: requests stay pending until the test answers
// them, notifications are pushed explicitly, and nothing depends on a timeout.

import assert from 'assert';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import {
	INyalaQueryStateChangedEvent,
	INyalaRuntimeCallResult,
	INyalaRuntimeState,
	NyalaRuntimeCommand,
} from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { INyalaRuntimeErrorObject } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { INyalaCatalog, INyalaConnectionHandle, INyalaConnectionService, INyalaConnectionState, INyalaRuntimeBridge } from '../../connections/common/nyalaConnectionService.js';
import { NyalaQueryContextService } from '../../query/common/nyalaQueryContextService.js';
import { NyalaQueryExecutionService } from '../../query/common/nyalaQueryExecutionService.js';
import { NyalaWriteService } from '../../query/common/nyalaWrites.js';
import { NyalaQueryResultsService } from '../../query/common/nyalaQueryResultsService.js';

interface IRequest {
	readonly command: NyalaRuntimeCommand;
	readonly params: any;
	readonly answer: DeferredPromise<INyalaRuntimeCallResult<any>>;
	/** Set by tests that answer the same request from a loop, so they do not complete it twice. */
	answered?: boolean;
}

class FakeBridge implements INyalaRuntimeBridge {

	declare readonly _serviceBrand: undefined;

	readonly requests: IRequest[] = [];
	/** When set, every result.release call rejects instead of answering. */
	rejectResultRelease = false;
	/** When set, the next call of that command waits for it before answering. */
	private readonly gates = new Map<string, DeferredPromise<void>>();
	readonly stateChanges = new Emitter<INyalaRuntimeState>();
	readonly onDidChangeState = this.stateChanges.event;
	readonly queryChanges = new Emitter<INyalaQueryStateChangedEvent>();
	readonly onDidChangeQueryState = this.queryChanges.event;

	async getState(): Promise<INyalaRuntimeState> {
		return { generation: 1, status: 'ready' };
	}

	call<T>(command: NyalaRuntimeCommand, params: object): Promise<INyalaRuntimeCallResult<T>> {
		if (command === NyalaRuntimeCommand.ResultRelease && this.rejectResultRelease) {
			return Promise.reject(new Error('ipc closed'));
		}
		const gate = this.gates.get(command);
		if (gate) {
			this.gates.delete(command);
			return gate.p.then(() => this.enqueue(command, params)) as Promise<INyalaRuntimeCallResult<T>>;
		}
		return this.enqueue(command, params) as Promise<INyalaRuntimeCallResult<T>>;
	}

	private enqueue(command: NyalaRuntimeCommand, params: object): Promise<INyalaRuntimeCallResult<any>> {
		const answer = new DeferredPromise<INyalaRuntimeCallResult<any>>();
		this.requests.push({ command, params, answer });
		return answer.p;
	}

	hold(command: NyalaRuntimeCommand): DeferredPromise<void> {
		const gate = new DeferredPromise<void>();
		this.gates.set(command, gate);
		return gate;
	}

	/** Requests of a command that were issued but not answered yet, oldest first. */
	pending(command: NyalaRuntimeCommand): IRequest[] {
		return this.requests.filter(request => request.command === command);
	}

	async flush(): Promise<void> {
		for (let index = 0; index < 4; index++) {
			await Promise.resolve();
		}
	}

	dispose(): void {
		this.stateChanges.dispose();
		this.queryChanges.dispose();
	}
}

class FakeConnectionService implements INyalaConnectionService {

	declare readonly _serviceBrand: undefined;

	readonly changes = new Emitter<void>();
	readonly onDidChangeConnections = this.changes.event;
	readonly runtimeChanges = new Emitter<INyalaRuntimeState>();
	readonly onDidChangeRuntime = this.runtimeChanges.event;

	rows: INyalaConnectionState[] = [];
	readonly losses: INyalaConnectionHandle[] = [];

	reportConnectionLoss(handle: INyalaConnectionHandle, reason?: 'transaction'): void {
		this.losses.push(handle);
		if (reason === 'transaction') {
			this.rows = this.rows.map(row => row.handle?.sessionId === handle.sessionId ? { ...row, status: 'lost', handle: undefined } : row);
			this.changes.fire();
		}
	}
	runtimeState: INyalaRuntimeState = { generation: 1, status: 'ready' };

	get connections(): readonly INyalaConnectionState[] {
		return this.rows;
	}

	async addProfile(): Promise<string> {
		throw new Error('seeded by the test');
	}

	async restoreProfiles(): Promise<void> { }

	async refreshRuntime(): Promise<INyalaRuntimeState> {
		return this.runtimeState;
	}

	async connect(): Promise<void> { }

	async disconnect(): Promise<void> { }

	async refresh(): Promise<void> { }

	catalog(): INyalaCatalog | undefined {
		return undefined;
	}

	async listObjects(): Promise<never> {
		throw new Error('unused');
	}

	async describe(): Promise<never> {
		throw new Error('unused');
	}

	setRuntime(state: INyalaRuntimeState): void {
		this.runtimeState = state;
		this.runtimeChanges.fire(state);
	}

	dispose(): void {
		this.changes.dispose();
		this.runtimeChanges.dispose();
	}
}

function connected(profileId: string, sessionId: string): INyalaConnectionState {
	const handle: INyalaConnectionHandle = { profileId, sessionId, sessionGeneration: 1, runtimeGeneration: 1 };
	return { profile: { profileId, displayName: `${profileId}.sqlite`, target: { driver: 'sqlite', path: `/tmp/${profileId}.sqlite`, readOnly: true } }, status: 'connected', handle };
}

function stateEvent(executionId: string, state: INyalaQueryStateChangedEvent['state'], sequence: number, extra: Partial<INyalaQueryStateChangedEvent> = {}): INyalaQueryStateChangedEvent {
	return { runtimeGeneration: 1, executionId, state, sequence, ...extra };
}

function failure(kind: string, extra: Partial<{ sent: boolean; answered: boolean; safeDetail: string }> = {}): INyalaRuntimeCallResult<any> {
	const error: INyalaRuntimeErrorObject = { code: -32000, message: kind, data: { kind, retryable: false, safeDetail: extra.safeDetail } };
	return { ok: false, runtimeGeneration: 1, error, ...extra } as INyalaRuntimeCallResult<any>;
}

suite('Nyala query execution service', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let bridge: FakeBridge;
	let connections: FakeConnectionService;
	let contextService: NyalaQueryContextService;
	let service: NyalaQueryExecutionService;

	setup(() => {
		bridge = store.add(new FakeBridge());
		connections = store.add(new FakeConnectionService());
		contextService = store.add(new NyalaQueryContextService(connections, new NullLogService(), bridge));
		service = store.add(new NyalaQueryExecutionService(bridge, contextService, connections, new NullLogService()));
	});

	async function boundTab(queryId: string, profileId = 'p_a', sessionId = 's_a'): Promise<string> {
		connections.rows = [connected(profileId, sessionId), ...connections.rows];
		const context = contextService.create(queryId);
		const result = await contextService.bind(context, profileId);
		assert.strictEqual(result.ok, true);
		return queryId;
	}

	async function start(queryId: string, sql = 'SELECT 1;', mode: 'statement' | 'selection' | 'script' | 'explain' = 'statement'): Promise<{ promise: Promise<any>; request: IRequest }> {
		const promise = service.execute(queryId, sql, mode);
		await bridge.flush();
		const pending = bridge.pending(NyalaRuntimeCommand.QueryExecute);
		return { promise, request: pending[pending.length - 1] };
	}

	function transaction(action: 'begin' | 'commit' | 'rollback', queryId = 'q_1') {
		return contextService.transactions.run(contextService.get(queryId)!, action, 'Tab ' + queryId, service.executions);
	}

	async function begin() {
		await boundTab('q_1');
		connections.setRuntime({ generation: 1, status: 'ready', supportsTransactions: true });
		const pending = transaction('begin');
		const request = bridge.requests.at(-1)!;
		assert.strictEqual(request.command, NyalaRuntimeCommand.TransactionBegin);
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_a', state: 'active' } });
		assert.strictEqual(await pending, undefined);
		return contextService.get('q_1')!;
	}

	async function beginWrite() {
		await boundTab('q_1');
		const tab = contextService.get('q_1')!;
		connections.setRuntime({ generation: 1, status: 'ready', supportsTransactions: true, supportsWrites: true });
		const pending = contextService.transactions.run(tab, 'begin', 'Tab', [], 'test');
		const request = bridge.requests.at(-1)!;
		assert.strictEqual(request.command, NyalaRuntimeCommand.WriteBegin);
		assert.deepStrictEqual(request.params, { runtimeGeneration: 1, sessionGeneration: 1, sessionId: 's_a', ownerId: tab.ownerId, environment: 'test', confirmed: true });
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_w', state: 'active' } });
		assert.strictEqual(await pending, undefined);
		return tab;
	}

	test('write authority requires negotiation and rejects production profile labels', async () => {
		await boundTab('q_1', 'prod');
		const tab = contextService.get('q_1')!;
		for (const supportsWrites of [false, true]) {
			connections.setRuntime({ generation: 1, status: 'ready', supportsTransactions: true, supportsWrites });
			assert.ok(await contextService.transactions.run(tab, 'begin', 'Tab', [], 'test'));
		}
		assert.strictEqual(bridge.requests.length, 0);
	});

	test('production relabeling blocks the next change and commit but always permits rollback', async () => {
		const tab = await beginWrite();
		const row = connections.rows[0];
		connections.rows[0] = { ...row, profile: { ...row.profile, group: 'Production' } };
		assert.ok(await contextService.transactions.change(tab, { savepoint: 'create' }));
		assert.ok(await transaction('commit'));
		assert.strictEqual(bridge.requests.length, 1);
		const rollback = transaction('rollback');
		assert.strictEqual(bridge.requests.at(-1)!.command, NyalaRuntimeCommand.TransactionRollback);
		bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_w', state: 'rolledBack' } });
		await rollback;
		assert.strictEqual(tab.transactionState, 'idle');
	});

	test('DML is exclusive, reports row counts and restores the saved count on rollback to a savepoint', async () => {
		const tab = await beginWrite();
		const tx = contextService.transactions;
		const statements = [{ sql: 'DELETE FROM t WHERE id=1' }];
		assert.strictEqual((await service.execute('q_1', 'SELECT 1', 'statement')).ok, false);
		const other = contextService.create('q_2');
		await contextService.bind(other, 'p_a');
		assert.ok(await tx.change(other, { statements }));
		const create = tx.change(tab, { savepoint: 'create' });
		assert.ok(await transaction('commit'));
		assert.strictEqual(bridge.requests.at(-1)!.command, NyalaRuntimeCommand.WriteSavepoint);
		bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_w', active: true } });
		await create;
		const apply = tx.change(tab, { statements });
		assert.ok(await tx.change(tab, { statements }));
		const request = bridge.requests.at(-1)!;
		assert.strictEqual(request.command, NyalaRuntimeCommand.WriteApply);
		assert.deepStrictEqual(request.params.statements, statements);
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_w', statementCount: 1, affectedRows: 1 } });
		assert.strictEqual(await apply, undefined);
		assert.strictEqual(tab.transaction?.write?.affectedRows, 1);
		const undo = tx.change(tab, { savepoint: 'rollback' });
		bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_w', active: true } });
		await undo;
		assert.strictEqual(tab.transaction?.write?.affectedRows, 0);
		const commit = transaction('commit');
		assert.strictEqual(bridge.requests.at(-1)!.params.confirmed, true);
		bridge.requests.at(-1)!.answer.complete(failure('PERMISSION_DENIED', { sent: false }));
		await commit;
		assert.strictEqual(tab.transactionState, 'active');
		const retry = transaction('commit');
		bridge.requests.at(-1)!.answer.complete(failure('UNKNOWN_COMMIT_STATUS', { sent: true }));
		await retry;
		assert.strictEqual(tab.transactionState, 'unknown');
		assert.ok(await transaction('commit'));
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.TransactionCommit).length, 2);
	});

	test('an optimistic write conflict requires rollback and cannot be committed', async () => {
		const tab = await beginWrite();
		const apply = contextService.transactions.change(tab, { statements: [{ sql: 'DELETE FROM t WHERE id=1', expectOne: true }] });
		bridge.requests.at(-1)!.answer.complete(failure('WRITE_CONFLICT', { answered: true }));
		assert.ok(await apply);
		assert.strictEqual(tab.transactionState, 'rollback-only');
		assert.ok(await transaction('commit'));
		const rollback = transaction('rollback');
		bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_w', state: 'rolledBack' } });
		await rollback;
		assert.strictEqual(tab.transactionState, 'idle');
	});

	for (const outcome of ['committed', 'cancelled', 'unknown', 'conflict', 'rollback-failed'] as const) {
		test('grid submission uses an isolated owner and releases the session on ' + outcome, async () => {
			await boundTab('q_1');
			connections.setRuntime({ generation: 1, status: 'ready', supportsTransactions: true, supportsWrites: true });
			const tab = contextService.get('q_1')!;
			const handle = tab.binding!;
			const writes = new class extends NyalaWriteService {
				override async chooseEnvironment() { return 'test' as const; }
			}(connections, contextService, service, new class extends mock<IQuickInputService>() { }());
			const token = store.add(new CancellationTokenSource());
			const statements = [{ sql: 'DELETE FROM t WHERE id=1', expectOne: true }];
			const result = writes.applyGrid(handle, statements, token.token);
			await bridge.flush();
			const begin = bridge.requests[0];
			assert.notStrictEqual(begin.params.ownerId, tab.ownerId);
			assert.strictEqual(tab.transactionState, 'blocked');
			begin.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_w', state: 'active' } });
			await bridge.flush();
			await bridge.flush();
			const apply = bridge.requests[1];
			assert.strictEqual(apply.command, NyalaRuntimeCommand.WriteApply);
			assert.deepStrictEqual(apply.params.statements, statements);
			if (outcome === 'cancelled') {
				token.cancel();
			}
			apply.answer.complete(outcome === 'conflict' || outcome === 'rollback-failed' ? failure('WRITE_CONFLICT', { answered: true }) :
				{ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_w', statementCount: 1, affectedRows: 1 } });
			await bridge.flush();
			await bridge.flush();
			const finish = bridge.requests[2];
			const abort = outcome === 'cancelled' || outcome === 'conflict' || outcome === 'rollback-failed';
			assert.strictEqual(finish.command, abort ? NyalaRuntimeCommand.TransactionRollback : NyalaRuntimeCommand.TransactionCommit);
			finish.answer.complete(outcome === 'rollback-failed' ? failure('INVALID_PARAMS', { answered: true }) : outcome === 'unknown' ? failure('UNKNOWN_COMMIT_STATUS', { sent: true }) :
				{ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_w', state: abort ? 'rolledBack' : 'committed' } });
			if (outcome === 'conflict') {
				await assert.rejects(result);
			} else {
				assert.strictEqual(await result, outcome === 'rollback-failed' ? 'unknown' : outcome);
			}
			assert.strictEqual(contextService.transactions.get(handle), undefined);
			assert.strictEqual(bridge.requests.length, 3);
		});
	}

	test('an import cannot start a transaction after a catalog refresh during authorization', async () => {
		await boundTab('q_1');
		connections.setRuntime({ generation: 1, status: 'ready', supportsTransactions: true, supportsWrites: true });
		const handle = contextService.get('q_1')!.binding!;
		const catalog = { tables: ['t'], views: [], indexes: [] };
		connections.catalog = () => catalog;
		let prompted = false;
		const writes = new class extends NyalaWriteService {
			override async chooseEnvironment() {
				prompted = true;
				connections.catalog = () => ({ ...catalog });
				return 'test' as const;
			}
		}(connections, contextService, service, new class extends mock<IQuickInputService>() { }());
		await assert.rejects(writes.applyGrid(handle, [{ sql: 'INSERT INTO t (id) VALUES (1)', expectOne: true }], CancellationToken.None, catalog));
		assert.ok(prompted);
		assert.strictEqual(bridge.requests.length, 0);
	});

	test('a cancelled preview cannot open or reconnect a session', async () => {
		const writes = new class extends NyalaWriteService {
			override async chooseEnvironment() { return 'test' as const; }
		}(connections, contextService, service, new class extends mock<IQuickInputService>() { }());
		const handle = connected('x', 's_x').handle!;
		assert.strictEqual(await writes.applyGrid(handle, [{ sql: 'DELETE FROM t WHERE id=1', expectOne: true }], CancellationToken.Cancelled), 'cancelled');
		assert.strictEqual(bridge.requests.length, 0);
	});

	test('transactions pin one tab, session and generation, rejecting other tabs and concurrent operations before IPC', async () => {
		const owner = await begin();
		const params = bridge.requests[0].params;
		assert.match(params.ownerId, /^tab_[0-9a-f]{32}$/);
		assert.deepStrictEqual(params, { ownerId: params.ownerId, runtimeGeneration: 1, sessionId: 's_a', sessionGeneration: 1 });
		const other = contextService.create('q_2');
		await contextService.bind(other, 'p_a');
		connections.rows.push(connected('p_b', 's_b'));
		assert.deepStrictEqual([owner.transactionState, other.transactionState, other.canExecute(connections.runtimeState)], ['active', 'blocked', false]);
		assert.strictEqual((await contextService.bind(owner, 'p_b')).ok, false);
		assert.ok(await transaction('commit', 'q_2'));
		assert.ok(await transaction('begin'));
		assert.strictEqual((await service.execute('q_2', 'SELECT 1', 'statement')).ok, false);
		assert.strictEqual((await service.execute('q_1', 'SELECT 1;', 'script')).ok, false);
		assert.strictEqual((await service.execute('q_1', 'SELECT 1', 'explain')).ok, false);
		assert.strictEqual(bridge.requests.length, 1);
		const { promise, request } = await start('q_1');
		assert.deepStrictEqual(request.params, { ...params, transactionId: 'tx_a', sql: 'SELECT 1;', mode: 'statement', maxInitialRows: 200, timeoutMs: 30000 });
		assert.ok(await transaction('commit'));
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await promise;
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 2));
		const commit = transaction('commit');
		assert.ok(await transaction('rollback'));
		assert.strictEqual((await service.execute('q_1', 'SELECT 2', 'statement')).ok, false);
		const finish = bridge.requests.at(-1)!;
		assert.strictEqual(finish.command, NyalaRuntimeCommand.TransactionCommit);
		assert.deepStrictEqual(finish.params, { ...params, transactionId: 'tx_a' });
		finish.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_a', state: 'committed' } });
		await commit;
		assert.deepStrictEqual([owner.transactionState, other.transactionState, other.canExecute(connections.runtimeState)], ['idle', 'idle', true]);
	});

	test('cancelled transactional query requires rollback and cannot commit', async () => {
		const owner = await begin();
		const { promise, request } = await start('q_1');
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await promise;
		bridge.queryChanges.fire(stateEvent('ex_1', 'cancelled', 2));
		assert.strictEqual(owner.transactionState, 'rollback-only');
		assert.ok(await transaction('commit'));
		assert.strictEqual((await service.execute('q_1', 'SELECT 2', 'statement')).ok, false);
		const rollback = transaction('rollback');
		const finish = bridge.requests.at(-1)!;
		assert.strictEqual(finish.command, NyalaRuntimeCommand.TransactionRollback);
		finish.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_a', state: 'rolledBack' } });
		await rollback;
		assert.strictEqual(owner.transactionState, 'idle');
	});

	test('an unknown commit retires the session and requires acknowledgement before a fresh binding', async () => {
		const owner = await begin();
		const commit = transaction('commit');
		bridge.requests.at(-1)!.answer.complete(failure('UNKNOWN_COMMIT_STATUS', { answered: true }));
		await commit;
		assert.deepStrictEqual([owner.transactionState, owner.binding, connections.losses.length], ['unknown', undefined, 1]);
		assert.match(owner.transactionIssue!.message, /Commit outcome unknown/);
		connections.rows = [connected('p_a', 's_new')];
		assert.strictEqual((await contextService.bind(owner, 'p_a')).ok, false);
		assert.ok(await transaction('commit'));
		owner.acknowledgeTransaction();
		assert.strictEqual((await contextService.bind(owner, 'p_a')).ok, true);
		assert.deepStrictEqual([owner.sessionId, owner.transactionState, bridge.requests.length], ['s_new', 'idle', 2]);
	});

	test('runtime loss while rolling back leaves an unknown outcome despite a late success', async () => {
		const owner = await begin();
		const rollback = transaction('rollback');
		connections.setRuntime({ generation: 2, status: 'ready', supportsTransactions: true });
		bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_a', state: 'rolledBack' } });
		await rollback;
		assert.strictEqual(owner.transactionState, 'unknown');
		assert.match(owner.transactionIssue!.message, /Rollback outcome unknown/);
		assert.deepStrictEqual(connections.losses, []);
	});

	test('a mismatched commit acknowledgement cannot end this transaction successfully', async () => {
		const owner = await begin();
		const commit = transaction('commit');
		bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_other', state: 'committed' } });
		await commit;
		assert.deepStrictEqual([owner.transactionState, owner.isBound, connections.losses.length], ['unknown', false, 1]);
	});

	test('the owner losing its session cannot resume a transaction after manual reconnect', async () => {
		const owner = await begin();
		connections.rows = [connected('p_a', 'new_session')];
		connections.changes.fire();
		assert.deepStrictEqual([owner.transactionState, owner.isBound, connections.losses.length], ['lost', false, 0]);
		assert.ok((await contextService.bind(owner, 'p_a')).ok);
		assert.deepStrictEqual([owner.transactionState, owner.sessionId, owner.transaction], ['idle', 'new_session', undefined]);
		assert.ok(await transaction('rollback'));
		assert.strictEqual(bridge.requests.length, 1);
	});

	test('a streaming SQLite cursor rejection returns the session to idle with a recovery action', async () => {
		await boundTab('q_1');
		connections.setRuntime({ generation: 1, status: 'ready', supportsTransactions: true });
		const pending = transaction('begin');
		bridge.requests.at(-1)!.answer.complete(failure('INVALID_PARAMS', { answered: true, safeDetail: 'finish reading or release live result cursors before starting a transaction' }));
		assert.match((await pending)!, /Stop Reading/);
		assert.strictEqual(contextService.get('q_1')!.transactionState, 'idle');
	});

	test('shutdown rolls back a live transaction and never commits it', async () => {
		const owner = await begin();
		const shutdown = contextService.transactions.shutdown();
		assert.strictEqual(bridge.requests.at(-1)!.command, NyalaRuntimeCommand.TransactionRollback);
		bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_a', state: 'rolledBack' } });
		await shutdown;
		assert.strictEqual(owner.transactionState, 'idle');
		assert.ok(await transaction('begin'));
		assert.strictEqual(bridge.requests.length, 2);
	});

	test('closing the owner during begin rolls back the late transaction exactly once', async () => {
		await boundTab('q_1');
		assert.ok(await transaction('begin'));
		assert.strictEqual(bridge.requests.length, 0);
		connections.setRuntime({ generation: 1, status: 'ready', supportsTransactions: true });
		const pending = transaction('begin');
		contextService.release('q_1');
		bridge.requests[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { state: 'active', transactionId: 'tx_a' } });
		await bridge.flush();
		assert.deepStrictEqual(bridge.requests.map(r => r.command), [NyalaRuntimeCommand.TransactionBegin, NyalaRuntimeCommand.TransactionRollback]);
		bridge.requests[1].answer.complete({ ok: true, runtimeGeneration: 1, result: { state: 'rolledBack', transactionId: 'tx_a' } });
		await pending;
	});

	test('MySQL binds its database and rejects scripts, multiple statements and tools negotiated only for PostgreSQL', async () => {
		const row = connected('mysql', 's_mysql');
		const pg = connected('pg', 's_pg');
		const displayName = 'inventory @ db.example:3306 (reader)';
		const target = { host: 'db.example', port: 3306, database: 'inventory', user: 'reader', sslMode: 'verify-full', readOnly: true } as const;
		connections.rows = [{
			...row,
			profile: { ...row.profile, displayName, target: { driver: 'mysql', ...target } },
		}, {
			...pg,
			profile: { ...pg.profile, displayName, target: { driver: 'postgresql', ...target } },
		}];
		connections.setRuntime({ generation: 1, status: 'ready', supportsMySQL: true, supportsPostgreSQL: true, supportsExplain: true, supportsResultExport: true });
		const context = contextService.create('q_1');
		await contextService.bind(context, 'pg');
		assert.strictEqual(context.binding?.profileName, displayName);
		await contextService.bind(context, 'mysql');
		assert.strictEqual(context.binding?.driver, 'mysql');
		assert.strictEqual(context.binding?.profileName, 'MySQL · ' + displayName);
		assert.strictEqual(context.defaultDatabase, 'inventory');
		assert.strictEqual(context.defaultSchema, 'inventory');
		assert.strictEqual((await service.execute('q_1', 'SELECT 1', 'explain')).ok, false);
		assert.strictEqual((await service.execute('q_1', 'SELECT 1', 'script')).ok, false);
		assert.strictEqual((await service.execute('q_1', 'SELECT 1; SELECT 2', 'selection')).ok, false);
		assert.strictEqual(bridge.requests.length, 0);
		const { promise, request } = await start('q_1', 'SELECT * FROM `inventory`.`items`;');
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await promise;
		assert.strictEqual(service.getExecution('q_1')?.snapshot.sessionId, 's_mysql');
		assert.ok(!service.getExecution('q_1')?.snapshot.exportable);
		await contextService.bind(context, 'pg');
		assert.strictEqual(context.binding?.profileName, displayName);
		assert.strictEqual(service.getExecution('q_1')?.snapshot.profileName, 'MySQL · ' + displayName);
		bridge.queryChanges.fire(stateEvent('ex_1', 'unknown', 2, {
			error: { code: -32002, message: 'Network unreachable', data: { kind: 'NETWORK_UNREACHABLE', retryable: true } },
		}));
		assert.deepStrictEqual(connections.losses, [row.handle]);
		assert.strictEqual(context.binding?.sessionId, 's_pg');
	});

	test('MySQL explains a single query with its bound session but never exports the plan', async () => {
		await boundTab('q_1');
		const context = contextService.get('q_1')!;
		context.bind({ ...context.binding!, driver: 'mysql' }, { readOnly: true });
		connections.setRuntime({ generation: 1, status: 'ready', supportsMySQL: true, supportsMySQLTools: true, supportsExplain: true, supportsResultExport: true });
		assert.strictEqual((await service.execute('q_1', 'SELECT 1; SELECT 2', 'explain')).ok, false);
		const sql = 'SELECT * FROM `items`';
		const { request, promise } = await start('q_1', sql, 'explain');
		assert.ok(request);
		assert.ok(request.params.mode === 'explain' && request.params.sql === sql && request.params.sessionId === 's_a');
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await promise;
		assert.ok(!service.getExecution('q_1')?.snapshot.exportable);
	});

	test('transaction control pauses export without releasing a paged result on the same session', async () => {
		await boundTab('q_1');
		const context = contextService.get('q_1')!;
		context.bind({ ...context.binding!, driver: 'postgresql' }, { readOnly: true });
		connections.setRuntime({ generation: 1, status: 'ready', supportsPostgreSQL: true, supportsTransactions: true, supportsResultExport: true });
		const editors = new class extends mock<IEditorService>() {
			override readonly onDidActiveEditorChange = Event.None;
		}();
		const results = store.add(new NyalaQueryResultsService(editors, service, contextService, connections));
		const pending = transaction('begin');
		bridge.pending(NyalaRuntimeCommand.TransactionBegin)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_a', state: 'active' } });
		await pending;
		const { request, promise } = await start('q_1');
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await promise;
		bridge.queryChanges.fire(stateEvent('ex_1', 'running', 2));
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'] }));
		bridge.pending(NyalaRuntimeCommand.ResultFetchPage)[0].answer.complete({
			ok: true, runtimeGeneration: 1, result: {
				columns: [{ ordinal: 0, name: 'n', nativeType: 'INTEGER' }], rows: [[{ type: 'int64', text: '1' }]], hasMore: true, nextCursor: 'next',
			}
		});
		await bridge.flush();
		assert.strictEqual(results.get('q_1')?.exportExecutionId, 'ex_1');
		const commit = transaction('commit');
		assert.strictEqual(results.get('q_1')?.exportExecutionId, undefined);
		assert.strictEqual(results.get('q_1')?.hasMore, true);
		bridge.pending(NyalaRuntimeCommand.TransactionCommit)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_a', state: 'committed' } });
		await commit;
		assert.strictEqual(results.get('q_1')?.exportExecutionId, 'ex_1');
		assert.strictEqual(results.get('q_1')?.hasMore, true);
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.ResultRelease).length, 0);
	});

	test('MySQL export uses the retained result and stops when the session changes', async () => {
		await boundTab('q_1');
		const context = contextService.get('q_1')!;
		context.bind({ ...context.binding!, driver: 'mysql' }, { readOnly: true });
		connections.setRuntime({ generation: 1, status: 'ready', supportsMySQL: true, supportsMySQLTools: true, supportsResultExport: true });
		assert.strictEqual((await service.execute('q_1', 'SELECT 1', 'explain')).ok, false);
		const { request, promise } = await start('q_1');
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await promise;
		bridge.queryChanges.fire(stateEvent('ex_1', 'running', 2));
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'] }));
		const lease = store.add(service.acquireResult('ex_1', 'rs_1')!);
		assert.strictEqual(service.canExport(lease), true);
		const chunk = service.exportChunk(lease, 'json', null);
		const exportRequest = bridge.pending(NyalaRuntimeCommand.ResultExport)[0];
		assert.deepStrictEqual(exportRequest.params, { runtimeGeneration: 1, sessionId: 's_a', sessionGeneration: 1, executionId: 'ex_1', resultId: 'rs_1', format: 'json', cursor: null });
		exportRequest.answer.complete({ ok: true, runtimeGeneration: 1, result: { text: '[', rowCount: 4501, nextCursor: 'next', hasMore: true } });
		assert.strictEqual((await chunk).rowCount, 4501);
		context.bind({ ...context.binding!, sessionGeneration: 2 }, { readOnly: true });
		await assert.rejects(service.exportChunk(lease, 'json', 'next'));
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.ResultExport).length, 1);
	});

	test('explain requires a supported driver and the negotiated capability', async () => {
		await boundTab('q_1');
		connections.setRuntime({ generation: 1, status: 'ready', supportsPostgreSQL: true, supportsExplain: true });
		assert.strictEqual((await service.execute('q_1', 'SELECT 1', 'explain')).ok, false);
		const context = contextService.get('q_1')!;
		context.bind({ ...context.binding!, driver: 'postgresql' }, { readOnly: true });
		connections.setRuntime({ generation: 1, status: 'ready', supportsPostgreSQL: true });
		assert.strictEqual((await service.execute('q_1', 'SELECT 1', 'explain')).ok, false);
		assert.strictEqual(bridge.requests.length, 0);
	});

	test('a connection change discards an in-flight export chunk and prevents continuation', async () => {
		await boundTab('q_1');
		connections.setRuntime({ generation: 1, status: 'ready', supportsResultExport: true, supportsPostgreSQL: true });
		const context = contextService.get('q_1')!;
		context.bind({ ...context.binding!, driver: 'postgresql' }, { readOnly: true });
		const { promise, request } = await start('q_1');
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await promise;
		bridge.queryChanges.fire(stateEvent('ex_1', 'running', 2));
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'] }));
		const lease = store.add(service.acquireResult('ex_1', 'rs_1')!);
		const chunk = service.exportChunk(lease, 'csv', null);
		const exportRequest = bridge.pending(NyalaRuntimeCommand.ResultExport)[0];
		assert.deepStrictEqual(exportRequest.params, { runtimeGeneration: 1, sessionId: 's_a', sessionGeneration: 1, executionId: 'ex_1', resultId: 'rs_1', format: 'csv', cursor: null });
		context.bind({ ...context.binding!, sessionId: 's_b' }, { readOnly: true });
		exportRequest.answer.complete({ ok: true, runtimeGeneration: 1, result: { text: 'a', rowCount: 1, nextCursor: 'next', hasMore: true } });
		await assert.rejects(chunk);
		await assert.rejects(service.exportChunk(lease, 'csv', 'next'));
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.ResultExport).length, 1);
	});

	test('switching targets before dispatch invalidates the pending explain request', async () => {
		await boundTab('q_1');
		connections.setRuntime({ generation: 1, status: 'ready', supportsPostgreSQL: true, supportsExplain: true });
		const context = contextService.get('q_1')!;
		context.bind({ ...context.binding!, driver: 'postgresql' }, { readOnly: true });
		const pending = service.execute('q_1', 'SELECT 1', 'explain');
		context.bind({ ...context.binding!, sessionId: 's_b' }, { readOnly: true });
		assert.strictEqual((await pending).ok, false);
		assert.strictEqual(bridge.requests.length, 0);
	});

	test('an expired export loses its lease and is not retried', async () => {
		await boundTab('q_1');
		connections.setRuntime({ generation: 1, status: 'ready', supportsPostgreSQL: true, supportsResultExport: true });
		const context = contextService.get('q_1')!;
		context.bind({ ...context.binding!, driver: 'postgresql' }, { readOnly: true });
		const { promise, request } = await start('q_1');
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await promise;
		bridge.queryChanges.fire(stateEvent('ex_1', 'running', 2));
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'] }));
		const lease = store.add(service.acquireResult('ex_1', 'rs_1')!);
		const chunk = service.exportChunk(lease, 'json', null);
		bridge.pending(NyalaRuntimeCommand.ResultExport)[0].answer.complete(failure('RESULT_EXPIRED'));
		await assert.rejects(chunk);
		assert.strictEqual(service.canExport(lease), false);
		assert.strictEqual(service.acquireResult('ex_1', 'rs_1'), undefined);
	});

	test('a run snapshots the bound session and sends exactly one execute request', async () => {
		await boundTab('q_1');

		const { promise, request } = await start('q_1', 'SELECT 42;', 'statement');
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		const started = await promise;

		assert.deepStrictEqual({
			ok: started.ok,
			params: request.params,
			session: service.getExecution('q_1')?.snapshot.sessionId,
			requests: bridge.pending(NyalaRuntimeCommand.QueryExecute).length,
		}, {
			ok: true,
			params: { sessionId: 's_a', sessionGeneration: 1, sql: 'SELECT 42;', mode: 'statement', timeoutMs: 30000, maxInitialRows: 200 },
			session: 's_a',
			requests: 1,
		});
	});

	test('an unbound tab, a switching tab and a tab without a context never reach the runtime', async () => {
		await boundTab('q_1');
		const unbound = contextService.create('q_2');
		contextService.create('q_3').beginSwitch('b.sqlite');
		connections.rows = [];

		const results = await Promise.all([
			service.execute('q_2', 'SELECT 1;', 'statement'),
			service.execute('q_3', 'SELECT 1;', 'statement'),
			service.execute('q_missing', 'SELECT 1;', 'statement'),
		]);

		assert.deepStrictEqual({
			results: results.map(result => result.ok),
			requests: bridge.pending(NyalaRuntimeCommand.QueryExecute).length,
			unboundStillUnbound: unbound.isBound,
		}, { results: [false, false, false], requests: 0, unboundStillUnbound: false });
	});

	test('a stale runtime generation blocks execution even though a binding still exists', async () => {
		await boundTab('q_1');
		// The runtime moved to a new generation, but the connection event has not reconciled the
		// context yet. A `binding !== undefined` check would run against a session that is gone.
		connections.runtimeState = { generation: 2, status: 'ready' };

		const result = await service.execute('q_1', 'SELECT 1;', 'statement');

		assert.deepStrictEqual({ ok: result.ok, requests: bridge.pending(NyalaRuntimeCommand.QueryExecute).length }, { ok: false, requests: 0 });
	});

	test('two tabs run against their own sessions, and a rebind after the start does not retarget a run', async () => {
		await boundTab('q_1', 'p_a', 's_a');
		await boundTab('q_2', 'p_b', 's_b');
		connections.rows = [...connections.rows, connected('p_c', 's_c')];

		const first = await start('q_1');
		const second = await start('q_2');
		// The user rebinds q_1 while its execute request is still in flight.
		await contextService.bind(contextService.create('q_1'), 'p_c');
		first.request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		second.request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_2', state: 'queued', sequence: 1 } });
		await Promise.all([first.promise, second.promise]);

		assert.deepStrictEqual({
			firstSession: first.request.params.sessionId,
			secondSession: second.request.params.sessionId,
			snapshot: service.getExecution('q_1')?.snapshot.sessionId,
			contextNow: contextService.get('q_1')?.sessionId,
		}, {
			firstSession: 's_a',
			secondSession: 's_b',
			snapshot: 's_a',
			contextNow: 's_c',
		}, 'the run keeps the target it started with');
	});

	test('a second run of the same query is refused while the first has not finished', async () => {
		await boundTab('q_1');
		const first = await start('q_1');
		first.request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'running', sequence: 1 } });

		const second = await service.execute('q_1', 'SELECT 2;', 'statement');

		assert.deepStrictEqual({ ok: second.ok, requests: bridge.pending(NyalaRuntimeCommand.QueryExecute).length }, { ok: false, requests: 1 });
	});

	test('a reply from another runtime generation is not adopted: the run is unknown', async () => {
		await boundTab('q_1');
		const { promise, request } = await start('q_1');
		request.answer.complete({ ok: true, runtimeGeneration: 2, result: { executionId: 'ex_9', state: 'queued', sequence: 1 } });

		const started = await promise;

		assert.deepStrictEqual({
			ok: started.ok,
			state: service.getExecution('q_1')?.state,
			unknownReason: service.getExecution('q_1')?.unknownReason,
			adopted: service.getExecutionById('ex_9') === undefined,
		}, {
			ok: false,
			state: 'unknown',
			unknownReason: 'runtime-restarted',
			adopted: true,
		});
	});

	test('a request the Main process refused is a plain failure, not unknown', async () => {
		await boundTab('q_1');
		const { promise, request } = await start('q_1');
		request.answer.complete(failure('INVALID_PARAMS', { sent: false, answered: false, safeDetail: 'mode statement and selection run one statement; use mode script' }));

		const started = await promise;
		const record = service.getExecution('q_1')!;

		assert.deepStrictEqual({
			ok: started.ok,
			state: record.state,
			notSent: record.notSent,
			unknownReason: record.unknownReason,
			message: started.ok ? undefined : started.message,
		}, {
			ok: false,
			state: 'failed',
			notSent: true,
			unknownReason: undefined,
			message: 'mode statement and selection run one statement; use mode script',
		});
	});

	test('a request that left the bridge without a usable answer is unknown, never "did not run"', async () => {
		await boundTab('q_1');
		const { promise, request } = await start('q_1');
		request.answer.complete(failure('RUNTIME_LOST', { sent: true, answered: false }));

		await promise;
		const record = service.getExecution('q_1')!;

		assert.deepStrictEqual({ state: record.state, notSent: record.notSent, unknownReason: record.unknownReason }, {
			state: 'unknown',
			notSent: undefined,
			unknownReason: 'reply-lost',
		});
	});

	test('a runtime that answered with an error before preparing the statement is a definitive failure', async () => {
		await boundTab('q_1');
		const { promise, request } = await start('q_1');
		request.answer.complete(failure('SQL_SYNTAX', { sent: true, answered: true, safeDetail: 'near "SELEC": syntax error' }));

		await promise;
		const record = service.getExecution('q_1')!;

		assert.deepStrictEqual({ state: record.state, notSent: record.notSent, kind: record.error?.data.kind }, {
			state: 'failed',
			notSent: true,
			kind: 'SQL_SYNTAX',
		});
	});

	async function running(queryId = 'q_1', executionId = 'ex_1'): Promise<IRequest> {
		await boundTab(queryId);
		const { promise, request } = await start(queryId);
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId, state: 'queued', sequence: 1 } });
		await promise;
		bridge.queryChanges.fire(stateEvent(executionId, 'running', 2));
		await bridge.flush();
		return request;
	}

	test('notifications advance the run; duplicates and older sequences are ignored', async () => {
		await running();

		bridge.queryChanges.fire(stateEvent('ex_1', 'streaming', 3, { resultIds: ['rs_1'] }));
		bridge.queryChanges.fire(stateEvent('ex_1', 'streaming', 3, { resultIds: ['rs_1'] }));
		bridge.queryChanges.fire(stateEvent('ex_1', 'running', 2));
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 4, { resultIds: ['rs_2'], elapsedMs: 0 }));
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 5, { elapsedMs: 98 }));

		assert.strictEqual(service.getExecution('q_1')?.elapsedMs, 0);
		assert.deepStrictEqual({
			state: service.getExecution('q_1')?.state,
			sequence: service.getExecution('q_1')?.sequence,
			results: service.getExecution('q_1')?.resultIds,
		}, { state: 'completed', sequence: 4, results: ['rs_1', 'rs_2'] });
	});

	test('a sequence gap triggers exactly one calibration and accepts its newer state', async () => {
		await running();

		bridge.queryChanges.fire(stateEvent('ex_1', 'streaming', 6, { resultIds: ['rs_1'] }));
		await bridge.flush();
		const calibrations = bridge.pending(NyalaRuntimeCommand.QueryGetState);
		// A second notification during the read must not start a second one.
		bridge.queryChanges.fire(stateEvent('ex_1', 'streaming', 7));
		await bridge.flush();

		calibrations[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'completed', sequence: 6, resultIds: ['rs_1'], elapsedMs: 12 } });
		await bridge.flush();

		assert.strictEqual(service.getExecution('q_1')?.elapsedMs, 12);
		assert.deepStrictEqual({
			calibrations: calibrations.length,
			state: service.getExecution('q_1')?.state,
			sequence: service.getExecution('q_1')?.sequence,
		}, { calibrations: 1, state: 'completed', sequence: 6 });
	});

	test('a late calibration cannot unlock a new run that reused the execution id', async () => {
		await running();
		bridge.queryChanges.fire(stateEvent('ex_1', 'streaming', 6));
		const stale = bridge.pending(NyalaRuntimeCommand.QueryGetState)[0];
		connections.setRuntime({ generation: 2, status: 'ready' });
		const row = connected('p_b', 's_b');
		connections.rows = [{ ...row, handle: { ...row.handle!, runtimeGeneration: 2 } }];
		const context = contextService.create('q_2');
		assert.strictEqual((await contextService.bind(context, 'p_b')).ok, true);
		const { promise, request } = await start('q_2');
		request.answer.complete({ ok: true, runtimeGeneration: 2, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		assert.strictEqual((await promise).ok, true);
		bridge.queryChanges.fire(stateEvent('ex_1', 'running', 5, { runtimeGeneration: 2 }));
		stale.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'completed', sequence: 6 } });
		await bridge.flush();
		bridge.queryChanges.fire(stateEvent('ex_1', 'running', 6, { runtimeGeneration: 2 }));
		await bridge.flush();
		const pending = bridge.pending(NyalaRuntimeCommand.QueryGetState).filter(request => request !== stale);
		assert.strictEqual(pending.length, 1);
		pending[0].answer.complete({ ok: true, runtimeGeneration: 2, result: { executionId: 'ex_1', state: 'running', sequence: 6 } });
		await bridge.flush();
		assert.strictEqual(service.getExecution('q_2')?.sequence, 6);
	});

	test('a terminal run ignores every later notification', async () => {
		await running();
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3));
		bridge.queryChanges.fire(stateEvent('ex_1', 'running', 4));
		bridge.queryChanges.fire(stateEvent('ex_1', 'failed', 5));

		assert.deepStrictEqual({ state: service.getExecution('q_1')?.state, sequence: service.getExecution('q_1')?.sequence }, { state: 'completed', sequence: 3 });
	});

	test('a notification from a dead generation cannot move the run', async () => {
		await running();

		bridge.queryChanges.fire({ ...stateEvent('ex_1', 'completed', 3), runtimeGeneration: 2 });

		assert.deepStrictEqual({ state: service.getExecution('q_1')?.state, sequence: service.getExecution('q_1')?.sequence }, { state: 'running', sequence: 2 });
	});

	test('cancel marks the request, not the outcome, and never invents a sequence', async () => {
		await running();

		const cancelling = service.cancel('ex_1');
		await bridge.flush();
		const cancelRequest = bridge.pending(NyalaRuntimeCommand.QueryCancel)[0];
		cancelRequest.answer.complete({ ok: true, runtimeGeneration: 1, result: { accepted: true, state: 'running' } });
		await cancelling;

		assert.deepStrictEqual({ state: service.getExecution('q_1')?.state, sequence: service.getExecution('q_1')?.sequence }, { state: 'cancel_requested', sequence: 2 });

		bridge.queryChanges.fire(stateEvent('ex_1', 'cancelled', 3));
		assert.strictEqual(service.getExecution('q_1')?.state, 'cancelled');
	});

	test('a cancel reply that reports a terminal outcome settles the run', async () => {
		await running();

		const cancelling = service.cancel('ex_1');
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.QueryCancel)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { accepted: false, state: 'completed' } });
		await cancelling;

		assert.deepStrictEqual({ state: service.getExecution('q_1')?.state, sequence: service.getExecution('q_1')?.sequence }, { state: 'completed', sequence: 2 });
	});

	test('a cancel that cannot be delivered leaves the outcome unknown, not cancelled', async () => {
		await running();

		const cancelling = service.cancel('ex_1');
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.QueryCancel)[0].answer.complete(failure('RUNTIME_LOST', { sent: true, answered: false }));
		await cancelling;

		assert.deepStrictEqual({ state: service.getExecution('q_1')?.state, reason: service.getExecution('q_1')?.unknownReason }, {
			state: 'unknown',
			reason: 'reply-lost',
		});
	});

	test('a confirmed network loss identifies the original session and never replays a query', async () => {
		const original = connected('p_a', 's_a');
		connections.rows = [{
			...original,
			profile: { ...original.profile, target: { driver: 'postgresql', host: 'db.example', port: 5432, database: 'reports', user: 'reader', sslMode: 'verify-full', readOnly: true } },
		}, connected('p_b', 's_b')];
		const context = contextService.create('q_1');
		await contextService.bind(context, 'p_a');
		assert.strictEqual(context.binding?.driver, 'postgresql');
		assert.strictEqual(context.defaultDatabase, 'reports');
		const { promise, request } = await start('q_1');
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await promise;
		await contextService.bind(context, 'p_b');
		bridge.queryChanges.fire(stateEvent('ex_1', 'unknown', 2, {
			error: { code: -32002, message: 'Network unreachable', data: { kind: 'NETWORK_UNREACHABLE', retryable: true } },
		}));
		assert.deepStrictEqual(connections.losses, [original.handle]);
		assert.strictEqual(context.binding?.profileId, 'p_b');
		assert.strictEqual(context.defaultDatabase, undefined);
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.QueryExecute).length, 1);
	});

	test('an UNKNOWN_COMMIT_STATUS failure is preserved verbatim and has no retry path', async () => {
		await boundTab('q_1');
		const { promise, request } = await start('q_1');
		const error: INyalaRuntimeErrorObject = {
			code: -32013,
			message: 'The commit status could not be verified',
			data: { kind: 'UNKNOWN_COMMIT_STATUS', retryable: false, executionRollback: 'unknown' },
		};
		request.answer.complete({ ok: false, runtimeGeneration: 1, error, sent: true, answered: true });
		await promise;

		assert.deepStrictEqual({
			state: service.getExecution('q_1')?.state,
			kind: service.getExecution('q_1')?.error?.data.kind,
			rollback: service.getExecution('q_1')?.error?.data.executionRollback,
		}, { state: 'failed', kind: 'UNKNOWN_COMMIT_STATUS', rollback: 'unknown' });
	});

	test('completed results stay readable: the run has ended, the lease has not', async () => {
		await running();
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'] }));
		await bridge.flush();

		const lease = service.acquireResult('ex_1', 'rs_1');
		assert.ok(lease);

		const fetch = service.fetchPage(lease!, null, 50);
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.ResultFetchPage)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { columns: [], rows: [], hasMore: false, nextCursor: null } });
		const page = await fetch;

		assert.deepStrictEqual({ page, withoutLease: service.acquireResult('ex_1', 'rs_9') }, { page: { columns: [], rows: [], hasMore: false, nextCursor: null }, withoutLease: undefined });

		lease!.dispose();
		await bridge.flush();
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.ResultRelease).length, 1, 'the last lease sends exactly one release');

		lease!.dispose();
		await bridge.flush();
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.ResultRelease).length, 1, 'releasing twice does not send twice');
	});

	test('a result stays alive while any consumer still holds a lease', async () => {
		await running();
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'] }));
		await bridge.flush();

		const first = service.acquireResult('ex_1', 'rs_1')!;
		const second = service.acquireResult('ex_1', 'rs_1')!;
		first.dispose();
		await bridge.flush();
		const releasesAfterFirst = bridge.pending(NyalaRuntimeCommand.ResultRelease).length;
		second.dispose();
		await bridge.flush();

		assert.deepStrictEqual({ releasesAfterFirst, releasesAfterSecond: bridge.pending(NyalaRuntimeCommand.ResultRelease).length }, {
			releasesAfterFirst: 0,
			releasesAfterSecond: 1,
		});
	});

	test('a result id from another execution is refused before any RPC', async () => {
		await running('q_1', 'ex_1');
		await boundTab('q_2');
		const second = await start('q_2');
		second.request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_2', state: 'completed', sequence: 2, resultIds: ['rs_2'] } });
		await second.promise;
		bridge.queryChanges.fire(stateEvent('ex_2', 'completed', 3, { resultIds: ['rs_2'] }));
		await bridge.flush();

		assert.deepStrictEqual({
			crossExecution: service.acquireResult('ex_1', 'rs_2'),
			unknownResult: service.acquireResult('ex_2', 'rs_unknown'),
		}, { crossExecution: undefined, unknownResult: undefined });
	});

	test('a runtime generation change voids open runs and drops their results without releasing them', async () => {
		await running();
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'] }));
		await bridge.flush();
		const lease = service.acquireResult('ex_1', 'rs_1')!;

		connections.setRuntime({ generation: 2, status: 'ready' });
		await bridge.flush();
		lease.dispose();
		await bridge.flush();

		assert.deepStrictEqual({
			executionState: service.getExecution('q_1')?.state,
			acquireAfterRestart: service.acquireResult('ex_1', 'rs_1'),
			releases: bridge.pending(NyalaRuntimeCommand.ResultRelease).length,
		}, {
			// A run that had already finished keeps its honest outcome; only open runs become
			// unknown. What changed is that its results are gone and nothing was sent to the new
			// process.
			executionState: 'completed',
			acquireAfterRestart: undefined,
			releases: 0,
		}, 'old-generation handles are forgotten locally, never sent to the new process');
	});

	test('a closed tab cancels a running execution and abandons one that has not replied yet', async () => {
		await boundTab('q_1');
		const pending = await start('q_1');

		contextService.release('q_1');
		await bridge.flush();

		pending.request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await pending.promise;
		await bridge.flush();

		// The tab is gone, so the record is no longer reachable by query id; it stays reachable by
		// execution id until its terminal state arrives.
		assert.deepStrictEqual({
			queryEntry: service.getExecution('q_1'),
			abandoned: service.getExecutionById('ex_1')?.abandoned,
			cancels: bridge.pending(NyalaRuntimeCommand.QueryCancel).map(request => request.params),
		}, {
			queryEntry: undefined,
			abandoned: true,
			cancels: [{ executionId: 'ex_1', reason: 'user' }],
		});
	});

	test('a closed tab cancels an execution it already knows', async () => {
		await running();

		contextService.release('q_1');
		await bridge.flush();

		assert.deepStrictEqual(bridge.pending(NyalaRuntimeCommand.QueryCancel).map(request => request.params), [{ executionId: 'ex_1', reason: 'user' }]);
	});

	test('finished runs that own no results are forgotten, so the window does not keep one record per run', async () => {
		await boundTab('q_1');
		for (let index = 0; index < 3; index++) {
			const { promise, request } = await start('q_1');
			request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: `ex_${index + 1}`, state: 'queued', sequence: 1 } });
			await promise;
			bridge.queryChanges.fire(stateEvent(`ex_${index + 1}`, 'completed', 2));
			await bridge.flush();
		}

		assert.deepStrictEqual({
			records: service.executions.length,
			oldest: service.getExecutionById('ex_1'),
			newest: service.getExecutionById('ex_3')?.state,
		}, {
			records: 1,
			oldest: undefined,
			newest: 'completed',
		});
	});

	test('the result budget refuses more handles than the runtime can hold', async () => {
		await running('q_1', 'ex_1');
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1', 'rs_2', 'rs_3', 'rs_4'] }));
		await bridge.flush();

		assert.deepStrictEqual({
			accepted: ['rs_1', 'rs_2', 'rs_3'].filter(resultId => service.acquireResult('ex_1', resultId) !== undefined),
			refused: service.acquireResult('ex_1', 'rs_4'),
			flag: service.getExecution('q_1')?.resultLimitReached ?? false,
		}, {
			accepted: ['rs_1', 'rs_2', 'rs_3'],
			refused: undefined,
			flag: true,
		});
	});

	//#region Notifications that arrive before the execute continuation

	test('notifications that arrive before the execute continuation are replayed, not lost', async () => {
		await boundTab('q_1');
		const { promise, request } = await start('q_1');

		// The main process dispatches the success reply and the following notifications in one
		// turn; the service's await continuation has not run yet when these fire.
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		bridge.queryChanges.fire(stateEvent('ex_1', 'running', 2));
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'], error: { code: -32013, message: 'commit unknown', data: { kind: 'UNKNOWN_COMMIT_STATUS', retryable: false, executionRollback: 'unknown' } } }));
		await promise;

		assert.deepStrictEqual({
			state: service.getExecution('q_1')?.state,
			sequence: service.getExecution('q_1')?.sequence,
			results: service.getExecution('q_1')?.resultIds,
			kind: service.getExecution('q_1')?.error?.data.kind,
			buffered: service.bufferedNotificationCount,
		}, {
			state: 'completed',
			sequence: 3,
			results: ['rs_1'],
			kind: 'UNKNOWN_COMMIT_STATUS',
			buffered: 0,
		});
	});

	test('an early notification for another generation is dropped instead of being replayed', async () => {
		await boundTab('q_1');
		const { promise, request } = await start('q_1');

		bridge.queryChanges.fire({ ...stateEvent('ex_1', 'completed', 3), runtimeGeneration: 2 });
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await promise;

		assert.deepStrictEqual({ state: service.getExecution('q_1')?.state, sequence: service.getExecution('q_1')?.sequence }, { state: 'queued', sequence: 1 });
	});

	test('the early buffer is bounded and cleared with the generation', async () => {
		for (let execution = 0; execution < 40; execution++) {
			for (let sequence = 2; sequence < 12; sequence++) {
				bridge.queryChanges.fire(stateEvent(`ex_unknown_${execution}`, 'running', sequence));
			}
		}
		const buffered = service.bufferedNotificationCount;

		connections.setRuntime({ generation: 2, status: 'ready' });
		await bridge.flush();

		assert.deepStrictEqual({ bounded: buffered <= 16 * 8, cleared: service.bufferedNotificationCount }, { bounded: true, cleared: 0 });
	});

	test('a duplicated early notification is applied once', async () => {
		await boundTab('q_1');
		const { promise, request } = await start('q_1');

		bridge.queryChanges.fire(stateEvent('ex_1', 'streaming', 2, { resultIds: ['rs_1'] }));
		bridge.queryChanges.fire(stateEvent('ex_1', 'streaming', 2, { resultIds: ['rs_1'] }));
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await promise;

		assert.deepStrictEqual({ state: service.getExecution('q_1')?.state, sequence: service.getExecution('q_1')?.sequence, results: service.getExecution('q_1')?.resultIds }, {
			state: 'streaming',
			sequence: 2,
			results: ['rs_1'],
		});
	});

	//#endregion

	//#region Result ownership

	test('the fourth result of one execution is released instead of silently dropped', async () => {
		await boundTab('q_1');
		await running('q_1', 'ex_1');
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1', 'rs_2', 'rs_3', 'rs_4'] }));
		await bridge.flush();

		assert.deepStrictEqual({
			kept: ['rs_1', 'rs_2', 'rs_3'].filter(resultId => service.acquireResult('ex_1', resultId) !== undefined),
			refused: service.acquireResult('ex_1', 'rs_4'),
			released: bridge.pending(NyalaRuntimeCommand.ResultRelease).map(request => request.params),
		}, {
			kept: ['rs_1', 'rs_2', 'rs_3'],
			refused: undefined,
			released: [{ resultId: 'rs_4' }],
		});
	});

	test('rerunning a query releases unleased script results while preserving the leased page', async () => {
		await running();
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1', 'rs_2'] }));
		await bridge.flush();
		const lease = service.acquireResult('ex_1', 'rs_1')!;

		const { promise, request } = await start('q_1', 'SELECT 2;');
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_2', state: 'queued', sequence: 1 } });
		await promise;
		const oldSql = service.getExecutionById('ex_1')?.snapshot.sql;
		const releases = () => bridge.pending(NyalaRuntimeCommand.ResultRelease).map(entry => entry.params);
		const beforeDispose = releases();
		lease.dispose();
		await bridge.flush();

		assert.deepStrictEqual({ oldSql, beforeDispose, afterDispose: releases(), previous: service.getExecutionById('ex_1') }, {
			oldSql: '',
			beforeDispose: [{ resultId: 'rs_2' }],
			afterDispose: [{ resultId: 'rs_2' }, { resultId: 'rs_1' }],
			previous: undefined,
		});
	});

	test('closing a finished query detaches it, drops the SQL text, and frees unleased results', async () => {
		await boundTab('q_1');
		await running('q_1', 'ex_1');
		const sqlBefore = service.getExecution('q_1')?.snapshot.sql;
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1', 'rs_2'] }));
		await bridge.flush();

		contextService.release('q_1');
		await bridge.flush();

		assert.deepStrictEqual({
			sqlBefore,
			detached: service.getExecution('q_1'),
			recordStillThere: service.getExecutionById('ex_1') !== undefined,
			results: service.resultHandleCount,
			releases: bridge.pending(NyalaRuntimeCommand.ResultRelease).map(request => request.params),
		}, {
			sqlBefore: 'SELECT 1;',
			detached: undefined,
			recordStillThere: false,
			results: 0,
			releases: [{ resultId: 'rs_1' }, { resultId: 'rs_2' }],
		});
	});

	test('a leased result survives the query closing until the last lease is released', async () => {
		await boundTab('q_1');
		await running('q_1', 'ex_1');
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'] }));
		await bridge.flush();
		const lease = service.acquireResult('ex_1', 'rs_1')!;

		contextService.release('q_1');
		await bridge.flush();
		const afterClose = { results: service.resultHandleCount, sql: service.getExecutionById('ex_1')?.snapshot.sql, releases: bridge.pending(NyalaRuntimeCommand.ResultRelease).length };

		lease.dispose();
		await bridge.flush();

		assert.deepStrictEqual({
			afterClose,
			afterLease: { results: service.resultHandleCount, record: service.getExecutionById('ex_1'), releases: bridge.pending(NyalaRuntimeCommand.ResultRelease).map(request => request.params) },
		}, {
			afterClose: { results: 1, sql: '', releases: 0 },
			afterLease: { results: 0, record: undefined, releases: [{ resultId: 'rs_1' }] },
		});
	});

	test('running and closing many queries does not grow records or handles with history', async () => {
		for (let index = 0; index < 8; index++) {
			const queryId = `q_cycle_${index}`;
			await boundTab(queryId, 'p_a', `s_${index}`);
			const { promise, request } = await start(queryId);
			request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: `ex_cycle_${index}`, state: 'queued', sequence: 1 } });
			await promise;
			bridge.queryChanges.fire(stateEvent(`ex_cycle_${index}`, 'completed', 2, { resultIds: [`rs_cycle_${index}`] }));
			await bridge.flush();
			contextService.release(queryId);
			await bridge.flush();
			// Releases occupy quota until the runtime answers them; answer every cycle so the next
			// run is judged against a recovered budget, not against pending calls.
			for (const release of bridge.pending(NyalaRuntimeCommand.ResultRelease)) {
				if (!release.answered) {
					release.answered = true;
					release.answer.complete({ ok: true, runtimeGeneration: 1, result: { released: true } });
				}
			}
			await bridge.flush();
		}

		assert.deepStrictEqual({
			queries: service.executions.length,
			records: service.executionRecordCount,
			results: service.resultHandleCount,
			releases: bridge.pending(NyalaRuntimeCommand.ResultRelease).length,
		}, {
			queries: 0,
			records: 0,
			results: 0,
			releases: 8,
		});
	});

	test('a release whose promise rejects is handled and still frees the local handle', async () => {
		await boundTab('q_1');
		await running('q_1', 'ex_1');
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'] }));
		await bridge.flush();
		const lease = service.acquireResult('ex_1', 'rs_1')!;
		bridge.rejectResultRelease = true;

		lease.dispose();
		await bridge.flush();
		await bridge.flush();

		assert.deepStrictEqual({ results: service.resultHandleCount, pending: service.pendingReleaseCount }, { results: 0, pending: 0 });
	});

	test('a new run waits for an evicted result to be released before assuming quota', async () => {
		await boundTab('q_1');
		await running('q_1', 'ex_1');
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1', 'rs_2', 'rs_3'] }));
		await bridge.flush();
		const releaseGate = bridge.hold(NyalaRuntimeCommand.ResultRelease);

		const second = service.execute('q_1', 'SELECT 2;', 'statement');
		await bridge.flush();
		const sentBeforeRelease = bridge.pending(NyalaRuntimeCommand.QueryExecute).length;

		releaseGate.complete();
		await bridge.flush();
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.ResultRelease).length, 3, 'every evicted handle has a release call');
		// Eviction releases several handles; every one must be answered before quota is recovered.
		for (const release of bridge.pending(NyalaRuntimeCommand.ResultRelease)) {
			release.answer.complete({ ok: true, runtimeGeneration: 1, result: { released: true } });
		}
		// The release chain (then/catch/finally, allSettled, the execute continuation) is several
		// microtask turns deep; flush it deterministically rather than sleeping.
		await bridge.flush();
		await bridge.flush();
		const third = bridge.pending(NyalaRuntimeCommand.QueryExecute);
		assert.strictEqual(third.length, 2, 'the run is sent only after every release settled');
		third[third.length - 1]?.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_2', state: 'queued', sequence: 1 } });
		const result = await second;

		assert.deepStrictEqual({ sentBeforeRelease, ok: result.ok, pendingReleases: service.pendingReleaseCount }, {
			sentBeforeRelease: 1,
			ok: true,
			pendingReleases: 0,
		});
	});

	//#endregion

	//#region IPC failures and convergence

	test('a rejected execute promise leaves the run unknown, never queued', async () => {
		await boundTab('q_1');
		const { promise, request } = await start('q_1');
		request.answer.error(new Error('ipc closed'));

		const result = await promise;

		assert.deepStrictEqual({ ok: result.ok, state: service.getExecution('q_1')?.state, reason: service.getExecution('q_1')?.unknownReason }, {
			ok: false,
			state: 'unknown',
			reason: 'reply-lost',
		});
	});

	test('a rejected cancel promise leaves the run unknown instead of hanging', async () => {
		await running();
		const cancelling = service.cancel('ex_1');
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.QueryCancel)[0].answer.error(new Error('ipc closed'));
		await cancelling;

		assert.deepStrictEqual({ state: service.getExecution('q_1')?.state, reason: service.getExecution('q_1')?.unknownReason }, { state: 'unknown', reason: 'reply-lost' });
	});

	test('a cancel reply that only says completed recovers its result ids through getState', async () => {
		await running();
		const cancelling = service.cancel('ex_1');
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.QueryCancel)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { accepted: false, state: 'completed' } });
		await cancelling;
		await bridge.flush();
		const calibration = bridge.pending(NyalaRuntimeCommand.QueryGetState);
		assert.strictEqual(calibration.length, 1, 'a terminal cancel reply without result ids asks for the metadata once');
		calibration[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'completed', sequence: 3, resultIds: ['rs_1'] } });
		await bridge.flush();

		assert.deepStrictEqual({ state: service.getExecution('q_1')?.state, results: service.getExecution('q_1')?.resultIds, acquirable: service.acquireResult('ex_1', 'rs_1') !== undefined }, {
			state: 'completed',
			results: ['rs_1'],
			acquirable: true,
		});
	});

	test('a late fetchPage answer is discarded when the generation changed while it was in flight', async () => {
		await boundTab('q_1');
		await running();
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'] }));
		await bridge.flush();
		const lease = service.acquireResult('ex_1', 'rs_1')!;
		const fetching = service.fetchPage(lease, null, 10);
		await bridge.flush();

		connections.setRuntime({ generation: 2, status: 'ready' });
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.ResultFetchPage)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { columns: [], rows: [[{ type: 'null' }]], hasMore: false, nextCursor: null } });

		await assert.rejects(() => fetching, /no longer available/);
	});

	test('a released lease cannot read a page', async () => {
		await boundTab('q_1');
		await running();
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1'] }));
		await bridge.flush();
		const lease = service.acquireResult('ex_1', 'rs_1')!;
		lease.dispose();
		await bridge.flush();

		await assert.rejects(() => service.fetchPage(lease, null, 10), /no longer available/);
	});

	//#endregion

	//#region Runtime generation boundaries

	test('disposing the service while waiting for result quota prevents dispatch', async () => {
		await boundTab('q_1');
		const attempt = service.execute('q_1', 'SELECT 1;', 'statement');
		service.dispose();
		await bridge.flush();
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.QueryExecute).length, 0);
		assert.strictEqual((await attempt).ok, false);
	});

	test('disposing the service before an execute reply prevents adopting it', async () => {
		await boundTab('q_1');
		const { promise, request } = await start('q_1');
		service.dispose();
		request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		assert.strictEqual((await promise).ok, false);
		assert.strictEqual(service.executionRecordCount, 0);
	});

	test('a cancel receipt from another generation cannot report cancellation', async () => {
		await running();
		const pending = service.cancel('ex_1');
		bridge.pending(NyalaRuntimeCommand.QueryCancel)[0].answer.complete({ ok: true, runtimeGeneration: 2, result: { accepted: true, state: 'cancelled' } });
		await pending;
		assert.strictEqual(service.getExecution('q_1')?.state, 'unknown');
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.QueryGetState).length, 0);
	});

	test('a late execute reply for a closed tab cannot adopt an id from a retired runtime', async () => {
		await boundTab('q_1');
		const late = await start('q_1');
		contextService.release('q_1');
		connections.setRuntime({ generation: 2, status: 'ready' });
		late.request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		assert.strictEqual((await late.promise).ok, false);
		assert.strictEqual(service.executionRecordCount, 0);
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.QueryCancel).length, 0);
	});

	test('a restart drops an abandoned lease and its execution together', async () => {
		await finishedWithResults(['rs_1']);
		const lease = service.acquireResult('ex_1', 'rs_1')!;
		contextService.release('q_1');
		assert.strictEqual(service.executionRecordCount, 1);
		connections.setRuntime({ generation: 2, status: 'ready' });
		lease.dispose();
		assert.strictEqual(service.executionRecordCount, 0);
		assert.strictEqual(service.resultHandleCount, 0);
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.ResultRelease).length, 0);
	});

	test('restart frees pending quota even if old releases fail during the next run', async () => {
		await finishedWithResults(['rs_1', 'rs_2', 'rs_3', 'rs_4']);
		service.releaseResults('ex_1');
		const retired = bridge.pending(NyalaRuntimeCommand.ResultRelease);
		assert.strictEqual(retired.length, 4);
		connections.setRuntime({ generation: 2, status: 'ready' });
		assert.strictEqual(service.pendingReleaseCount, 0);
		const row = connected('p_b', 's_b');
		connections.rows = [{ ...row, handle: { ...row.handle!, runtimeGeneration: 2 } }];
		const context = contextService.create('q_2');
		assert.strictEqual((await contextService.bind(context, 'p_b')).ok, true);
		const { promise, request } = await start('q_2');
		request.answer.complete({ ok: true, runtimeGeneration: 2, result: { executionId: 'ex_2', state: 'queued', sequence: 1 } });
		assert.strictEqual((await promise).ok, true);
		bridge.queryChanges.fire(stateEvent('ex_2', 'completed', 2, { runtimeGeneration: 2, resultIds: ['rs_5'] }));
		service.releaseResults('ex_2');
		for (const release of retired) {
			if (release.params.resultId === 'rs_2') {
				release.answer.error(new Error('ipc closed'));
			} else {
				release.answer.complete(failure('RUNTIME_LOST', { sent: true, answered: false }));
			}
		}
		await bridge.flush();
		assert.strictEqual(service.pendingReleaseCount, 1);
		assert.strictEqual(service.unconfirmedReleaseCount, 0);
		bridge.pending(NyalaRuntimeCommand.ResultRelease).at(-1)!.answer.complete({ ok: true, runtimeGeneration: 2, result: { released: true } });
		await bridge.flush();
		assert.strictEqual(service.pendingReleaseCount, 0);
	});

	test('a retired runtime cannot trigger metadata retrieval on a late cancel reply', async () => {
		await running();
		const pending = service.cancel('ex_1');
		connections.setRuntime({ generation: 2, status: 'ready' });
		bridge.pending(NyalaRuntimeCommand.QueryCancel)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { accepted: false, state: 'completed' } });
		await pending;
		assert.strictEqual(service.getExecution('q_1')?.state, 'unknown');
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.QueryGetState).length, 0);
	});

	test('an abandoned execution is forgotten even if cancellation loses its reply', async () => {
		for (const rejected of [true, false]) {
			await abandonedRunning();
			const cancel = bridge.pending(NyalaRuntimeCommand.QueryCancel).at(-1)!;
			if (rejected) {
				cancel.answer.error(new Error('ipc closed'));
			} else {
				cancel.answer.complete(failure('RUNTIME_LOST', { sent: true, answered: false }));
			}
			await bridge.flush();
			assert.strictEqual(service.executionRecordCount, 0);
		}
	});

	test('a stopped runtime cannot restore result handles from late cancel metadata', async () => {
		await terminalWithMetadataCalibration();
		connections.setRuntime({ generation: 1, status: 'stopped' });
		bridge.pending(NyalaRuntimeCommand.QueryGetState)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'completed', sequence: 3, resultIds: ['rs_1'] } });
		await bridge.flush();
		assert.strictEqual(service.getExecution('q_1')?.state, 'completed');
		assert.strictEqual(service.resultHandleCount, 0);
		assert.strictEqual(service.executionRecordCount, 0);
	});

	//#endregion

	//#region F1 · quota only after a confirmed release

	async function finishedWithResults(resultIds: string[], executionId = 'ex_1'): Promise<void> {
		await running('q_1', executionId);
		bridge.queryChanges.fire(stateEvent(executionId, 'completed', 3, { resultIds }));
		await bridge.flush();
	}

	test('a release the runtime confirmed frees the slot', async () => {
		await boundTab('q_1');
		await finishedWithResults(['rs_1', 'rs_2', 'rs_3']);
		const leases = ['rs_1', 'rs_2', 'rs_3'].map(resultId => service.acquireResult('ex_1', resultId)!);
		for (const lease of leases) {
			lease.dispose();
		}
		await bridge.flush();

		for (const release of bridge.pending(NyalaRuntimeCommand.ResultRelease)) {
			release.answer.complete({ ok: true, runtimeGeneration: 1, result: { released: true } });
		}
		await bridge.flush();

		assert.deepStrictEqual({
			results: service.resultHandleCount,
			pending: service.pendingReleaseCount,
			unconfirmed: service.unconfirmedReleaseCount,
		}, { results: 0, pending: 0, unconfirmed: 0 });
	});

	test('a release the runtime could not confirm keeps its slot, and a new run is refused', async () => {
		await boundTab('q_1');
		await finishedWithResults(['rs_1', 'rs_2', 'rs_3']);
		for (const resultId of ['rs_1', 'rs_2', 'rs_3']) {
			service.acquireResult('ex_1', resultId)!.dispose();
		}
		await bridge.flush();
		for (const release of bridge.pending(NyalaRuntimeCommand.ResultRelease)) {
			release.answer.complete(failure('RUNTIME_LOST', { sent: true, answered: false }));
		}
		await bridge.flush();

		const attempt = await service.execute('q_1', 'SELECT 2;', 'statement');

		assert.deepStrictEqual({
			unconfirmed: service.unconfirmedReleaseCount,
			ok: attempt.ok,
			requests: bridge.pending(NyalaRuntimeCommand.QueryExecute).length,
		}, {
			unconfirmed: 3,
			ok: false,
			requests: 1,
		}, 'an unproven release must not make the service believe the quota came back');
	});

	test('a rejected release promise counts as unconfirmed, never as freed', async () => {
		await boundTab('q_1');
		await finishedWithResults(['rs_1']);
		service.acquireResult('ex_1', 'rs_1')!.dispose();
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.ResultRelease)[0].answer.error(new Error('ipc closed'));
		await bridge.flush();

		assert.deepStrictEqual({ pending: service.pendingReleaseCount, unconfirmed: service.unconfirmedReleaseCount, results: service.resultHandleCount }, {
			pending: 0,
			unconfirmed: 1,
			results: 0,
		});
	});

	test('a release the runtime refused is provably free and does not occupy quota', async () => {
		await boundTab('q_1');
		await finishedWithResults(['rs_1']);
		service.acquireResult('ex_1', 'rs_1')!.dispose();
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.ResultRelease)[0].answer.complete(failure('INVALID_PARAMS', { sent: true, answered: true }));
		await bridge.flush();

		assert.strictEqual(service.unconfirmedReleaseCount, 0);
	});

	test('a generation change frees the quota the dead process was holding', async () => {
		await boundTab('q_1');
		await finishedWithResults(['rs_1']);
		service.acquireResult('ex_1', 'rs_1')!.dispose();
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.ResultRelease)[0].answer.complete(failure('RUNTIME_LOST', { sent: true, answered: false }));
		await bridge.flush();
		const before = service.unconfirmedReleaseCount;

		connections.setRuntime({ generation: 2, status: 'ready' });
		await bridge.flush();

		assert.deepStrictEqual({ before, after: service.unconfirmedReleaseCount }, { before: 1, after: 0 });
	});

	test('a release still in flight blocks a new run until it settles', async () => {
		await boundTab('q_1');
		await finishedWithResults(['rs_1', 'rs_2', 'rs_3']);
		for (const resultId of ['rs_1', 'rs_2', 'rs_3']) {
			service.acquireResult('ex_1', resultId)!.dispose();
		}
		await bridge.flush();

		const attempt = service.execute('q_1', 'SELECT 2;', 'statement');
		await bridge.flush();
		const beforeAnswer = { pending: service.pendingReleaseCount, executes: bridge.pending(NyalaRuntimeCommand.QueryExecute).length };

		for (const release of bridge.pending(NyalaRuntimeCommand.ResultRelease)) {
			release.answer.complete({ ok: true, runtimeGeneration: 1, result: { released: true } });
		}
		await bridge.flush();
		await bridge.flush();
		const after = bridge.pending(NyalaRuntimeCommand.QueryExecute);
		after[after.length - 1]?.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_2', state: 'queued', sequence: 1 } });
		const result = await attempt;

		assert.deepStrictEqual({ beforeAnswer, ok: result.ok }, { beforeAnswer: { pending: 3, executes: 1 }, ok: true });
	});

	//#endregion

	//#region F2 · abandoned runs settle at their terminal state

	async function abandonedRunning(executionId = 'ex_1'): Promise<void> {
		await boundTab('q_1');
		await running('q_1', executionId);
		contextService.release('q_1');
		await bridge.flush();
	}

	test('a run closed while running is cleaned up when it is cancelled', async () => {
		await abandonedRunning();
		const cancelled = bridge.pending(NyalaRuntimeCommand.QueryCancel)[0];
		cancelled.answer.complete({ ok: true, runtimeGeneration: 1, result: { accepted: true, state: 'running' } });
		await bridge.flush();
		bridge.queryChanges.fire(stateEvent('ex_1', 'cancelled', 3));
		await bridge.flush();

		assert.deepStrictEqual({
			records: service.executionRecordCount,
			byId: service.getExecutionById('ex_1'),
			handles: service.resultHandleCount,
		}, { records: 0, byId: undefined, handles: 0 });
	});

	test('a run closed before its reply is cancelled and cleaned up when the cancel settles', async () => {
		await boundTab('q_1');
		const pending = await start('q_1');
		contextService.release('q_1');
		await bridge.flush();
		pending.request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await pending.promise;
		await bridge.flush();
		const cancel = bridge.pending(NyalaRuntimeCommand.QueryCancel)[0];
		cancel.answer.complete({ ok: true, runtimeGeneration: 1, result: { accepted: true, state: 'cancelled' } });
		await bridge.flush();
		await bridge.flush();

		assert.deepStrictEqual({
			records: service.executionRecordCount,
			sqlLeft: service.getExecutionById('ex_1'),
			cancels: bridge.pending(NyalaRuntimeCommand.QueryCancel).length,
		}, { records: 0, sqlLeft: undefined, cancels: 1 });
	});

	test('a run closed while running that completes with results releases them and is forgotten', async () => {
		await abandonedRunning();
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 3, { resultIds: ['rs_1', 'rs_2'] }));
		await bridge.flush();

		assert.deepStrictEqual({
			records: service.executionRecordCount,
			handles: service.resultHandleCount,
			releases: bridge.pending(NyalaRuntimeCommand.ResultRelease).map(request => request.params),
		}, { records: 0, handles: 0, releases: [{ resultId: 'rs_1' }, { resultId: 'rs_2' }] });
	});

	test('a closed run cancelled by the runtime is forgotten without a pointless metadata read', async () => {
		await abandonedRunning();
		const cancel = bridge.pending(NyalaRuntimeCommand.QueryCancel)[0];
		cancel.answer.complete({ ok: true, runtimeGeneration: 1, result: { accepted: true, state: 'cancelled' } });
		await bridge.flush();
		await bridge.flush();

		assert.deepStrictEqual({
			records: service.executionRecordCount,
			calibrations: bridge.pending(NyalaRuntimeCommand.QueryGetState).length,
		}, { records: 0, calibrations: 0 });
	});

	test('closing a bound query just before a completed cancel reply releases its unseen result once', async () => {
		connections.setRuntime({ generation: 1, status: 'ready', supportsBindings: true });
		await boundTab('q_1');
		const run = service.execute('q_1', 'SELECT ?', 'statement', { bindings: [{ type: 'text', value: 'private-value' }] });
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.QueryExecute)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await run;
		bridge.queryChanges.fire(stateEvent('ex_1', 'running', 2));
		const cancelling = service.cancel('ex_1');
		contextService.release('q_1');
		for (const cancel of bridge.pending(NyalaRuntimeCommand.QueryCancel)) {
			cancel.answer.complete({ ok: true, runtimeGeneration: 1, result: { accepted: false, state: 'completed' } });
		}
		await cancelling;
		await bridge.flush();
		const reads = bridge.pending(NyalaRuntimeCommand.QueryGetState);
		assert.strictEqual(reads.length, 1);
		const snapshot = service.getExecutionById('ex_1')!.snapshot;
		assert.strictEqual(snapshot.sql, '');
		assert.ok(!JSON.stringify(snapshot).includes('private-value'));
		reads[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'completed', sequence: 3, resultIds: ['rs_1'] } });
		await bridge.flush();
		assert.deepStrictEqual(bridge.pending(NyalaRuntimeCommand.ResultRelease).map(r => r.params), [{ resultId: 'rs_1' }]);
		assert.strictEqual(service.pendingReleaseCount, 1);
		assert.strictEqual(service.executionRecordCount, 0);
		assert.strictEqual(service.resultHandleCount, 0);
	});

	test('closing a script while cancellation resolves never releases the same result twice', async () => {
		await boundTab('q_1');
		const editors = new class extends mock<IEditorService>() {
			override readonly onDidActiveEditorChange = Event.None;
		}();
		const results = store.add(new NyalaQueryResultsService(editors, service, contextService, connections));
		const run = results.runScript('q_1', 'SELECT 1; SELECT 2;', false);
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.QueryExecute)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'queued', sequence: 1 } });
		await bridge.flush();
		bridge.queryChanges.fire(stateEvent('ex_1', 'running', 2));
		contextService.release('q_1');
		bridge.pending(NyalaRuntimeCommand.QueryCancel)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { accepted: false, state: 'completed' } });
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.QueryGetState)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'completed', sequence: 3, resultIds: ['rs_1'] } });
		await run;
		await bridge.flush();
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.QueryExecute).length, 1);
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.ResultFetchPage).length, 0);
		assert.deepStrictEqual(bridge.pending(NyalaRuntimeCommand.ResultRelease).map(r => r.params), [{ resultId: 'rs_1' }]);
		assert.strictEqual(service.executionRecordCount, 0);
	});

	test('a leased result of a closed run survives its record, and the record goes with the last lease', async () => {
		await boundTab('q_1');
		await finishedWithResults(['rs_1']);
		const lease = service.acquireResult('ex_1', 'rs_1')!;
		contextService.release('q_1');
		await bridge.flush();

		const afterClose = { handles: service.resultHandleCount, sql: service.getExecutionById('ex_1')?.snapshot.sql, records: service.executionRecordCount };
		lease.dispose();
		await bridge.flush();

		assert.deepStrictEqual({
			afterClose,
			afterLease: { handles: service.resultHandleCount, records: service.executionRecordCount },
		}, {
			afterClose: { handles: 1, sql: '', records: 1 },
			afterLease: { handles: 0, records: 0 },
		}, 'the SQL text is gone while the record still serves a leased result');
	});

	test('a run closed while running that ends unknown is forgotten', async () => {
		await abandonedRunning();
		bridge.queryChanges.fire(stateEvent('ex_1', 'unknown', 3, { error: { code: -32012, message: 'runtime lost', data: { kind: 'RUNTIME_LOST', retryable: true } } }));
		await bridge.flush();

		assert.deepStrictEqual({ records: service.executionRecordCount, byId: service.getExecutionById('ex_1') }, { records: 0, byId: undefined });
	});

	test('closing several running queries in a row leaves no records or handles behind', async () => {
		for (let index = 0; index < 5; index++) {
			const queryId = `q_abandon_${index}`;
			await boundTab(queryId, 'p_a', `s_${index}`);
			const { promise, request } = await start(queryId);
			request.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: `ex_abandon_${index}`, state: 'running', sequence: 1 } });
			await promise;
			contextService.release(queryId);
			await bridge.flush();
			bridge.queryChanges.fire(stateEvent(`ex_abandon_${index}`, 'completed', 2, { resultIds: [`rs_abandon_${index}`] }));
			await bridge.flush();
			for (const release of bridge.pending(NyalaRuntimeCommand.ResultRelease)) {
				if (!release.answered) {
					release.answered = true;
					release.answer.complete({ ok: true, runtimeGeneration: 1, result: { released: true } });
				}
			}
			await bridge.flush();
		}

		assert.deepStrictEqual({
			records: service.executionRecordCount,
			handles: service.resultHandleCount,
			unconfirmed: service.unconfirmedReleaseCount,
			releases: bridge.pending(NyalaRuntimeCommand.ResultRelease).length,
		}, { records: 0, handles: 0, unconfirmed: 0, releases: 5 });
	});

	//#endregion

	//#region F3 · metadata calibration

	async function terminalWithMetadataCalibration(): Promise<void> {
		await boundTab('q_1');
		await running();
		const cancelling = service.cancel('ex_1');
		await bridge.flush();
		bridge.pending(NyalaRuntimeCommand.QueryCancel)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { accepted: false, state: 'completed' } });
		await cancelling;
		await bridge.flush();
	}

	test('a calibration reply from another generation is refused, not installed', async () => {
		await terminalWithMetadataCalibration();
		const calibration = bridge.pending(NyalaRuntimeCommand.QueryGetState)[0];

		calibration.answer.complete({ ok: true, runtimeGeneration: 2, result: { executionId: 'ex_1', state: 'completed', sequence: 3, resultIds: ['rs_1'] } });
		await bridge.flush();

		assert.deepStrictEqual({
			settled: service.getExecution('q_1')?.metadataSettled,
			unavailable: service.getExecution('q_1')?.metadataUnavailable,
			results: service.getExecution('q_1')?.resultIds,
			handles: service.resultHandleCount,
		}, {
			settled: undefined,
			unavailable: 'the reply belongs to another execution or runtime generation',
			results: [],
			handles: 0,
		});
	});

	test('a calibration reply for another execution id is refused', async () => {
		await terminalWithMetadataCalibration();

		bridge.pending(NyalaRuntimeCommand.QueryGetState)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_other', state: 'completed', sequence: 3, resultIds: ['rs_1'] } });
		await bridge.flush();

		assert.deepStrictEqual({ settled: service.getExecution('q_1')?.metadataSettled, results: service.getExecution('q_1')?.resultIds }, { settled: undefined, results: [] });
	});

	test('a calibration that arrives after the tab closed releases results without retaining them', async () => {
		await terminalWithMetadataCalibration();
		contextService.release('q_1');
		await bridge.flush();

		bridge.pending(NyalaRuntimeCommand.QueryGetState)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'completed', sequence: 3, resultIds: ['rs_1'] } });
		await bridge.flush();

		assert.deepStrictEqual({ handles: service.resultHandleCount, records: service.executionRecordCount }, { handles: 0, records: 0 });
		assert.deepStrictEqual(bridge.pending(NyalaRuntimeCommand.ResultRelease).map(r => r.params), [{ resultId: 'rs_1' }]);
	});

	test('a closed run with a rejected metadata read is retired without a release', async () => {
		await terminalWithMetadataCalibration();
		contextService.release('q_1');
		bridge.pending(NyalaRuntimeCommand.QueryGetState)[0].answer.error(new Error('ipc closed'));
		await bridge.flush();
		assert.strictEqual(service.executionRecordCount, 0);
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.ResultRelease).length, 0);
	});

	test('restarting before a closed query recovers its metadata never releases a reused result id', async () => {
		await terminalWithMetadataCalibration();
		contextService.release('q_1');
		connections.setRuntime({ generation: 2, status: 'ready' });
		bridge.pending(NyalaRuntimeCommand.QueryGetState)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'completed', sequence: 3, resultIds: ['rs_1'] } });
		await bridge.flush();
		assert.strictEqual(service.executionRecordCount, 0);
		assert.strictEqual(bridge.pending(NyalaRuntimeCommand.ResultRelease).length, 0);
	});

	test('a rejected calibration is recorded as unavailable, not as settled', async () => {
		await terminalWithMetadataCalibration();

		bridge.pending(NyalaRuntimeCommand.QueryGetState)[0].answer.error(new Error('ipc closed'));
		await bridge.flush();

		assert.deepStrictEqual({ settled: service.getExecution('q_1')?.metadataSettled, unavailable: service.getExecution('q_1')?.metadataUnavailable }, {
			settled: undefined,
			unavailable: 'the runtime could not be reached',
		});
	});

	test('a calibration the runtime refuses keeps its safe detail', async () => {
		await terminalWithMetadataCalibration();

		bridge.pending(NyalaRuntimeCommand.QueryGetState)[0].answer.complete(failure('INVALID_SESSION', { sent: true, answered: true, safeDetail: 'the session is gone' }));
		await bridge.flush();

		assert.deepStrictEqual({ settled: service.getExecution('q_1')?.metadataSettled, unavailable: service.getExecution('q_1')?.metadataUnavailable }, {
			settled: undefined,
			unavailable: 'the session is gone',
		});
	});

	test('a successful calibration settles the metadata exactly once', async () => {
		await terminalWithMetadataCalibration();

		bridge.pending(NyalaRuntimeCommand.QueryGetState)[0].answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'completed', sequence: 3, resultIds: ['rs_1'], elapsedMs: 27 } });
		await bridge.flush();
		// A later notification must not start a second calibration for the same run.
		bridge.queryChanges.fire(stateEvent('ex_1', 'completed', 4, { resultIds: ['rs_1'] }));
		await bridge.flush();

		assert.deepStrictEqual({
			elapsedMs: service.getExecution('q_1')?.elapsedMs,
			settled: service.getExecution('q_1')?.metadataSettled,
			unavailable: service.getExecution('q_1')?.metadataUnavailable,
			results: service.getExecution('q_1')?.resultIds,
			calibrations: bridge.pending(NyalaRuntimeCommand.QueryGetState).length,
		}, {
			elapsedMs: 27,
			settled: true,
			unavailable: undefined,
			results: ['rs_1'],
			calibrations: 1,
		});
	});

	//#endregion
});
