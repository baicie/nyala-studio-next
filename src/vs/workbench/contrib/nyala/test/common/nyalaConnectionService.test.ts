/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Emitter } from '../../../../../base/common/event.js';
import { hasKey } from '../../../../../base/common/types.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ExtensionIdentifier, IExtensionDescription } from '../../../../../platform/extensions/common/extensions.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { TestSecretStorageService } from '../../../../../platform/secrets/test/common/testSecretStorageService.js';
import { StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { INyalaQueryStateChangedEvent, INyalaRuntimeCallResult, INyalaRuntimeState, NyalaRuntimeCommand } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { NyalaRequestError } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeRequest.js';
import { TestStorageService } from '../../../../test/common/workbenchTestServices.js';
import { NyalaQueryContextService } from '../../query/common/nyalaQueryContextService.js';
import { NyalaQueryExecutionService } from '../../query/common/nyalaQueryExecutionService.js';
import { countObjectRows, loadObjectPage, previewQuery } from '../../connections/common/nyalaObjectPreview.js';
import { INyalaConnectionService, INyalaRuntimeBridge, NyalaConnectionService, NYALA_PROFILES_STORAGE_KEY, PROFILE_ID_PATTERN, parseStoredProfiles } from '../../connections/common/nyalaConnectionService.js';

/**
 * A bridge that answers the commands the Connections service uses and records what it was asked.
 * A command may be held (`defer`) so a test can interleave two attempts against one service; the
 * held reply is delivered only when the test decides, which is how an overlapping connect, a
 * restart during a connect and a disconnect during a connect are staged deterministically.
 */
class FakeBridge implements INyalaRuntimeBridge {

	declare readonly _serviceBrand: undefined;

	readonly calls: { command: string; params: unknown }[] = [];
	readonly states = new Emitter<INyalaRuntimeState>();
	readonly onDidChangeState = this.states.event;
	readonly queries = new Emitter<INyalaQueryStateChangedEvent>();
	readonly onDidChangeQueryState = this.queries.event;
	state: INyalaRuntimeState = { generation: 1, status: 'ready' };
	/** Per-command answer; the default succeeds. */
	/** A command's answer, or `{ throws }` when the bridge call itself rejects. */
	readonly answers = new Map<string, INyalaRuntimeCallResult | { throws: string }>();
	/** Per-command gate: while set, `call` waits for it. */
	private readonly gates = new Map<string, DeferredPromise<void>>();
	/** Session ids handed out, so two opens are distinguishable. */
	private opens = 0;

	async getState(): Promise<INyalaRuntimeState> {
		return this.state;
	}

	/** Holds every later call of `command` until `release`. */
	hold(command: NyalaRuntimeCommand): DeferredPromise<void> {
		const gate = new DeferredPromise<void>();
		this.gates.set(command, gate);
		return gate;
	}

	async call<T>(command: NyalaRuntimeCommand, params: object): Promise<INyalaRuntimeCallResult<T>> {
		this.calls.push({ command, params });
		const gate = this.gates.get(command);
		if (gate) {
			this.gates.delete(command);
			await gate.p;
		}
		const answer = this.answers.get(command);
		if (answer) {
			// A bridge rejects when the IPC itself fails; that is not an RPC answer and must not be
			// confused with one.
			if (typeof (answer as { throws?: string }).throws === 'string') {
				throw new Error((answer as { throws: string }).throws);
			}
			return answer as INyalaRuntimeCallResult<T>;
		}
		switch (command) {
			case NyalaRuntimeCommand.TestConnection:
				return { ok: true, runtimeGeneration: this.state.generation, result: { ok: true, elapsedMs: 1 } } as INyalaRuntimeCallResult<T>;
			case NyalaRuntimeCommand.OpenConnection:
				this.opens++;
				return { ok: true, runtimeGeneration: this.state.generation, result: { sessionId: `s_${this.opens}`, sessionGeneration: 1, capabilities: {} } } as INyalaRuntimeCallResult<T>;
			case NyalaRuntimeCommand.CloseConnection:
				return { ok: true, runtimeGeneration: this.state.generation, result: { closed: true } } as INyalaRuntimeCallResult<T>;
			case NyalaRuntimeCommand.ListObjects:
				return {
					ok: true,
					runtimeGeneration: this.state.generation,
					result: { objects: [{ name: 'customers', kind: 'table', schema: 'main' }, { name: 'recent_orders', kind: 'view', schema: 'main' }, { name: 'customers_by_name', kind: 'index', schema: 'main' }], hasMore: false, nextCursor: null },
				} as INyalaRuntimeCallResult<T>;
			case NyalaRuntimeCommand.DescribeObject:
				return { ok: true, runtimeGeneration: this.state.generation, result: { columns: [{ ordinal: 0, name: 'id', nativeType: 'INTEGER', nullable: false, primaryKey: true }] } } as INyalaRuntimeCallResult<T>;
			default:
				throw new Error(`unexpected command ${command}`);
		}
	}

	/** The commands sent since `from`. */
	commands(from = 0): string[] {
		return this.calls.slice(from).map(call => call.command);
	}

	dispose(): void {
		this.states.dispose();
		this.queries.dispose();
	}
}

const PROFILE = { displayName: 'demo.sqlite', target: { driver: 'sqlite' as const, path: '/tmp/demo.sqlite', readOnly: true as const } };
const POSTGRES = {
	displayName: 'inventory @ pg.example.test:5432 (reader)',
	target: { driver: 'postgresql', host: 'pg.example.test', port: 5432, database: 'inventory', user: 'reader', sslMode: 'verify-full', readOnly: true },
} as const;
const MYSQL = { ...POSTGRES, target: { ...POSTGRES.target, driver: 'mysql' } } as const;

/** The profile a stored entry would have, as `restoreProfiles` rebuilds it. */
function storedProfile(profileId: string, path: string, displayName = 'demo.sqlite') {
	return { profileId, displayName, path, readOnly: true };
}

suite('Nyala connection service', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let bridge: FakeBridge;
	let storage: TestStorageService;
	let secrets: TestSecretStorageService;
	let extensions: IExtensionDescription[];
	let service: NyalaConnectionService;

	/** The service under test, with a storage the test may seed before construction. */
	function createService(registered = Promise.resolve(true)): NyalaConnectionService {
		return store.add(new NyalaConnectionService(bridge, new NullLogService(), storage, secrets, {
			extensions, whenInstalledExtensionsRegistered: () => registered
		}));
	}

	/** Adds a profile and returns the id the service assigned, which is its identity. */
	async function addProfile(target = PROFILE, instance: INyalaConnectionService = service): Promise<string> {
		return instance.addProfile(target);
	}

	setup(() => {
		bridge = store.add(new FakeBridge());
		storage = store.add(new TestStorageService());
		secrets = store.add(new TestSecretStorageService());
		extensions = [];
		service = createService();
	});

	/**
	 * The tree reads `connections[0]` in tests where one profile exists; with more than one, this
	 * resolves the row by id instead of by order.
	 */
	function stateOf(profileId: string): INyalaConnectionService['connections'][number] {
		const state = service.connections.find(candidate => candidate.profile.profileId === profileId);
		assert.ok(state, `no connection for ${profileId}`);
		return state;
	}

	//#region Connect / disconnect

	function enablePostgreSQL(): void {
		enableDriver('postgresql');
	}

	function enableDriver(driver: 'postgresql' | 'mysql'): void {
		extensions.push(new class extends mock<IExtensionDescription>() {
			override readonly identifier = new ExtensionIdentifier('nyala.' + driver);
			override readonly isBuiltin = true;
		}());
		bridge.state = { ...bridge.state, ...(driver === 'mysql' ? { supportsMySQL: true } : { supportsPostgreSQL: true }) };
		bridge.states.fire(bridge.state);
		bridge.answers.set(NyalaRuntimeCommand.ListObjects, {
			ok: true, runtimeGeneration: 1,
			result: { objects: [{ kind: 'schema', name: 'public' }], hasMore: true, nextCursor: 'more_schemas' },
		});
	}

	test('renaming and grouping retain the live handle and the connection copy has its own credential', async () => {
		enablePostgreSQL();
		const id = await service.addProfile(POSTGRES, 'first-input');
		await service.connect(id);
		const handle = stateOf(id).handle;
		const favorite = { kind: 'table', name: 'authors', schema: 'public' } as const;
		service.manageProfile(id, { kind: 'rename', name: 'Books' });
		service.manageProfile(id, { kind: 'group', name: 'Publishing' });
		service.manageProfile(id, { kind: 'favorite', object: favorite });
		assert.strictEqual(stateOf(id).handle, handle);
		const copy = service.manageProfile(id, { kind: 'duplicate', name: 'Review' });
		assert.notStrictEqual(copy, id);
		assert.strictEqual(stateOf(copy).status, 'disconnected');
		assert.strictEqual(stateOf(copy).profile.favorites, undefined);
		assert.strictEqual((await secrets.keys()).length, 1);
		service.dispose();
		service = createService();
		await service.restoreProfiles();
		await service.refreshRuntime();
		assert.strictEqual(stateOf(id).profile.displayName, 'Books');
		assert.deepStrictEqual(stateOf(id).profile.favorites, [favorite]);
		assert.strictEqual(stateOf(copy).profile.group, 'Publishing');
		assert.strictEqual(stateOf(copy).profile.displayName, 'Review');
		const before = bridge.calls.length;
		await service.connect(copy);
		assert.strictEqual(bridge.calls.length, before, 'no password is sent for a new copy');
		await service.setPassword(copy, 'second-input');
		await service.connect(copy);
		assert.deepStrictEqual(bridge.calls[before].params, { ...POSTGRES.target, password: 'second-input' });
		assert.strictEqual((await secrets.keys()).length, 2);
		assert.strictEqual(await service.addProfile(POSTGRES, 'updated-input'), id);
		assert.ok(!storage.get(NYALA_PROFILES_STORAGE_KEY, StorageScope.PROFILE, '').includes('-input'));
		service.manageProfile(id, { kind: 'favorite', object: favorite });
		assert.deepStrictEqual(stateOf(id).profile.favorites, []);
		assert.throws(() => service.manageProfile(id, { kind: 'rename', name: ' ' }));
		assert.throws(() => service.manageProfile(id, { kind: 'group', name: 'a\nb' }));
	});

	test('object preview quotes schema, table and all key parts and rejects invalid offsets', () => {
		const table = { name: 'a`b', schema: 's.ch' };
		assert.strictEqual(previewQuery(table, ['x', 'y`z'], 'mysql', 100), 'SELECT * FROM `s.ch`.`a``b` ORDER BY `x`, `y``z` LIMIT 101 OFFSET 100');
		assert.strictEqual(previewQuery({ name: 'a"b' }, [], 'sqlite', 0), 'SELECT * FROM "a""b" LIMIT 101 OFFSET 0');
		assert.throws(() => previewQuery(table, [], 'postgresql', -1));
		assert.throws(() => previewQuery({ name: 'a' }, [], 'postgresql', 0));
	});

	test('object preview bounds the selected batch and the last displayed row number', () => {
		const table = { name: 'data', schema: 'inventory' };
		for (const size of [25, 50, 100]) {
			const offset = Number.MAX_SAFE_INTEGER - size;
			assert.strictEqual(previewQuery(table, [], 'postgresql', offset, size), `SELECT * FROM "inventory"."data" LIMIT ${size + 1} OFFSET ${offset}`);
			assert.throws(() => previewQuery(table, [], 'postgresql', offset + 1, size));
		}
		for (const size of [-1, 0, 10, 25.5, 101, NaN, Infinity]) {
			assert.throws(() => previewQuery(table, [], 'postgresql', 0, size));
		}
	});

	async function previewServices() {
		const id = await addProfile();
		await service.connect(id);
		const handle = stateOf(id).handle!;
		const contexts = store.add(new NyalaQueryContextService(service, new NullLogService(), bridge));
		const executions = store.add(new NyalaQueryExecutionService(bridge, contexts, service, new NullLogService()));
		bridge.answers.set(NyalaRuntimeCommand.QueryExecute, { ok: true, runtimeGeneration: 1, result: { executionId: 'ex_1', state: 'running', sequence: 1 } });
		bridge.answers.set(NyalaRuntimeCommand.ResultRelease, { ok: true, runtimeGeneration: 1, result: { released: true } });
		return { contexts, executions, location: { handle, name: 'items' } };
	}

	test('a writable SQLite profile is rejected before a preview can acquire a session', async () => {
		const before = bridge.calls.length;
		const record = { ...PROFILE, profileId: 'unsafe', path: PROFILE.target.path, readOnly: false };
		assert.deepStrictEqual(parseStoredProfiles(JSON.stringify([record])), []);
		const untrusted = JSON.parse(JSON.stringify({ ...PROFILE, target: { ...PROFILE.target, readOnly: false } }));
		await assert.rejects(addProfile(untrusted), /read-only/);
		assert.deepStrictEqual(bridge.commands(before), []);
	});

	test('preview adopts only the original session, respects frame boundaries and releases the result', async () => {
		const { contexts, executions, location } = await previewServices();
		const columns = [{ name: 'id', ordinal: 0, nativeType: 'INT' }];
		const rows = [[{ type: 'int64', text: '1' }]];
		bridge.answers.set(NyalaRuntimeCommand.ResultFetchPage, { ok: true, runtimeGeneration: 1, result: { columns, rows, hasMore: true, nextCursor: 'next' } });
		const page = loadObjectPage(contexts, executions, location, ['id'], 50, CancellationToken.None, undefined, 25);
		await timeout(0);
		bridge.queries.fire({ runtimeGeneration: 1, state: 'completed', executionId: 'ex_1', sequence: 2, resultIds: ['rs_1'] });
		const result = await page;
		assert.strictEqual(result.hasMore, true);
		assert.deepStrictEqual(result.rows, rows);
		assert.strictEqual(result.rowOffset, 50);
		assert.deepStrictEqual(bridge.calls.filter(call => call.command === NyalaRuntimeCommand.ResultFetchPage).map(call => call.params),
			[{ resultId: 'rs_1', limit: 26 }]);
		assert.strictEqual(contexts.get(result.queryId!), undefined);
		assert.strictEqual(bridge.commands().filter(command => command === NyalaRuntimeCommand.ResultRelease).length, 1);
		await service.disconnect(location.handle.profileId);
		const calls = bridge.calls.length;
		await assert.rejects(loadObjectPage(contexts, executions, location, [], 0, CancellationToken.None));
		assert.strictEqual(bridge.calls.length, calls, 'never reconnects');
		await service.connect(location.handle.profileId);
		const reopened = bridge.calls.length;
		await assert.rejects(loadObjectPage(contexts, executions, location, [], 0, CancellationToken.None));
		await assert.rejects(countObjectRows(contexts, executions, location, CancellationToken.None));
		assert.strictEqual(bridge.calls.length, reopened, 'never adopts a replacement session');
	});

	test('a matching count uses the original bindings and retains full integer precision', async () => {
		bridge.state = { ...bridge.state, supportsBindings: true };
		bridge.states.fire(bridge.state);
		const { contexts, executions, location } = await previewServices();
		const columns = [{ ordinal: 0, name: 'label', nativeType: 'TEXT', nullable: true }];
		const value = 'O\'Brien -- ?';
		const rows = [[{ type: 'int64', text: '9007199254740993' }]];
		bridge.answers.set(NyalaRuntimeCommand.ResultFetchPage, { ok: true, runtimeGeneration: 1, result: { columns, rows, hasMore: false, nextCursor: null } });
		const count = countObjectRows(contexts, executions, location, CancellationToken.None, {
			metadata: { columns }, filter: { match: 'all', conditions: [{ column: 0, operator: 'eq', value }], order: [{ column: 0, direction: 'desc' }] }
		});
		await timeout(0);
		const id = executions.getExecutionById('ex_1')!.snapshot.queryId;
		bridge.queries.fire({ runtimeGeneration: 1, state: 'completed', executionId: 'ex_1', sequence: 2, resultIds: ['rs_1'] });
		assert.strictEqual(await count, 9007199254740993n);
		const call = bridge.calls.find(item => item.command === NyalaRuntimeCommand.QueryExecute)!.params as { sql: string; bindings: object[] };
		assert.strictEqual(call.sql, 'SELECT COUNT(*) FROM "items" AS t WHERE t."label" = ?');
		assert.deepStrictEqual(call.bindings, [{ type: 'text', value }]);
		assert.strictEqual(contexts.get(id), undefined);
		assert.strictEqual(bridge.commands().filter(command => command === NyalaRuntimeCommand.ResultRelease).length, 1);
	});

	test('counts accept a single exact nonnegative integer and reject partial or malformed results', async () => {
		const { contexts, executions, location } = await previewServices();
		const columns = [{ ordinal: 0, name: 'COUNT(*)', nativeType: 'INTEGER' }];
		const zero = { type: 'int64', text: '0' };
		const result = { columns, rows: [[zero]], hasMore: false, nextCursor: null };
		const read = async (reply: object) => {
			bridge.answers.set(NyalaRuntimeCommand.ResultFetchPage, { ok: true, runtimeGeneration: 1, result: reply });
			const count = countObjectRows(contexts, executions, { ...location, name: 'a"b', kind: 'view' }, CancellationToken.None);
			await timeout(0);
			bridge.queries.fire({ runtimeGeneration: 1, state: 'completed', executionId: 'ex_1', sequence: 2, resultIds: ['rs_1'] });
			return count;
		};
		assert.strictEqual(await read(result), 0n);
		const call = bridge.calls.find(item => item.command === NyalaRuntimeCommand.QueryExecute)!.params as { sql: string };
		assert.strictEqual(call.sql, 'SELECT COUNT(*) FROM "a""b"');
		assert.strictEqual(await read({ ...result, rows: [[{ type: 'decimal', text: '18446744073709551615' }]] }), 18446744073709551615n);
		for (const invalid of [
			{ columns: [] }, { rows: [] }, { rows: [[zero, zero]] }, { rows: [[zero], [zero]] }, { hasMore: true, nextCursor: 'more' },
			{ rows: [[{ type: 'float64', value: 1 }]] }, { rows: [[{ type: 'null' }]] },
			{ rows: [[{ type: 'int64', text: '9223372036854775808' }]] }, { rows: [[{ type: 'int64', text: 123 }]] },
			...['-1', '+1', '0.1', '00', '2e5', '18446744073709551616'].map(text => ({ rows: [[{ type: 'decimal', text }]] }))
		]) {
			await assert.rejects(read({ ...result, ...invalid }), /valid row count/);
		}
		assert.strictEqual(bridge.commands().filter(command => command === NyalaRuntimeCommand.ResultRelease).length,
			bridge.commands().filter(command => command === NyalaRuntimeCommand.ResultFetchPage).length);
	});

	test('stopping a count during fetch releases the lease and ignores the late total', async () => {
		const { contexts, executions, location } = await previewServices();
		const cancel = store.add(new CancellationTokenSource());
		const delayed = bridge.hold(NyalaRuntimeCommand.ResultFetchPage);
		const columns = [{ ordinal: 0, name: 'COUNT(*)', nativeType: 'INTEGER' }];
		const rows = [[{ type: 'int64', text: '9' }]];
		bridge.answers.set(NyalaRuntimeCommand.ResultFetchPage, { ok: true, runtimeGeneration: 1, result: { columns, rows, hasMore: false, nextCursor: null } });
		const count = countObjectRows(contexts, executions, location, cancel.token);
		await timeout(0);
		const id = executions.getExecutionById('ex_1')!.snapshot.queryId;
		bridge.queries.fire({ runtimeGeneration: 1, state: 'completed', executionId: 'ex_1', sequence: 2, resultIds: ['rs_1'] });
		await timeout(0);
		assert.strictEqual(bridge.commands().at(-1), NyalaRuntimeCommand.ResultFetchPage);
		cancel.cancel();
		await assert.rejects(count, { name: 'Canceled' });
		await delayed.complete();
		assert.strictEqual(contexts.get(id), undefined);
		assert.strictEqual(bridge.commands().filter(command => command === NyalaRuntimeCommand.ResultRelease).length, 1);
	});

	test('filtered pages bind data separately on the original session, preserve offsets and release the lease', async () => {
		bridge.state = { ...bridge.state, supportsBindings: true };
		bridge.states.fire(bridge.state);
		const { contexts, executions, location } = await previewServices();
		const columns = [{ ordinal: 0, name: 'label', nativeType: 'TEXT', nullable: true }];
		const value = 'O\'Brien -- ?';
		const rows = Array.from({ length: 51 }, () => [{ type: 'string', value }]);
		bridge.answers.set(NyalaRuntimeCommand.ResultFetchPage, { ok: true, runtimeGeneration: 1, result: { columns, rows, hasMore: false, nextCursor: null } });
		const page = loadObjectPage(contexts, executions, location, [], 100, CancellationToken.None, {
			metadata: { columns }, filter: { match: 'all', conditions: [{ column: 0, operator: 'eq', value }], order: [] }
		}, 50);
		await timeout(0);
		bridge.queries.fire({ runtimeGeneration: 1, state: 'completed', executionId: 'ex_1', sequence: 2, resultIds: ['rs_1'] });
		const result = await page;
		const call = bridge.calls.find(item => item.command === NyalaRuntimeCommand.QueryExecute)!.params as { sql: string; bindings: unknown };
		assert.ok(call.sql.includes(' WHERE ') && call.sql.endsWith(' LIMIT 51 OFFSET 100'));
		assert.ok(!call.sql.includes(value));
		assert.deepStrictEqual(call.bindings, [{ type: 'text', value }]);
		assert.strictEqual(result.rowOffset, 100);
		assert.deepStrictEqual([result.rows.length, result.hasMore], [50, true]);
		assert.strictEqual(contexts.get(result.queryId!), undefined);
		assert.strictEqual(bridge.commands().filter(command => command === NyalaRuntimeCommand.ResultRelease).length, 1);
	});

	test('stopping an object preview releases its context and cancels the specific execution', async () => {
		const { contexts, executions, location } = await previewServices();
		const cancel = store.add(new CancellationTokenSource());
		bridge.answers.set(NyalaRuntimeCommand.QueryCancel, { ok: true, runtimeGeneration: 1, result: { accepted: true, state: 'cancelled' } });
		const page = loadObjectPage(contexts, executions, location, [], 0, cancel.token);
		await timeout(0);
		const id = executions.getExecutionById('ex_1')!.snapshot.queryId;
		cancel.cancel();
		await assert.rejects(page);
		assert.strictEqual(contexts.get(id), undefined);
		assert.strictEqual(bridge.commands().at(-1), NyalaRuntimeCommand.QueryCancel);
	});

	test('object filters and extra metadata require the exact live handle', async () => {
		const profile = await addProfile();
		await service.connect(profile);
		const handle = stateOf(profile).handle!;
		const { sessionId, sessionGeneration } = handle;
		await service.listObjects(handle, ['view'], undefined, undefined, '%_');
		await service.describe(handle, { name: 'items' }, true);
		assert.deepStrictEqual(bridge.calls.slice(-2).map(call => call.params), [
			{ sessionId, sessionGeneration, kinds: ['view'], filter: '%_', limit: 1000 },
			{ sessionId, sessionGeneration, object: { name: 'items' }, details: true },
		]);
		await assert.rejects(service.describe({ ...handle, sessionGeneration: sessionGeneration + 1 }, { name: 'items' }, true));
		bridge.answers.set(NyalaRuntimeCommand.DescribeObject, { ok: true, result: { columns: [] }, runtimeGeneration: handle.runtimeGeneration + 1 });
		await assert.rejects(service.describe(handle, { name: 'items' }, true));
		await service.disconnect(profile);
		await assert.rejects(service.listObjects(handle, ['table']));
	});

	test('MySQL and PostgreSQL with identical endpoints keep separate profiles, secrets and live sessions', async () => {
		enablePostgreSQL();
		enableDriver('mysql');
		const pg = await service.addProfile(POSTGRES, 'pg-secret');
		const mysql = await service.addProfile(MYSQL, 'mysql-secret');
		assert.notStrictEqual(pg, mysql);
		assert.strictEqual(await service.addProfile(MYSQL, 'new-secret'), mysql);
		assert.strictEqual((await secrets.keys()).length, 2);
		const stored = storage.get(NYALA_PROFILES_STORAGE_KEY, StorageScope.PROFILE, '');
		assert.ok(!/password|secret/.test(stored + JSON.stringify(service.connections)));
		service.dispose();
		service = createService();
		await service.restoreProfiles();
		await service.refreshRuntime();
		await service.connect(pg);
		await service.connect(mysql);
		assert.deepStrictEqual(bridge.calls.filter(call => call.command === NyalaRuntimeCommand.OpenConnection).map(call => call.params), [
			{ ...POSTGRES.target, password: 'pg-secret' }, { ...MYSQL.target, password: 'new-secret' }
		]);
		const handle = stateOf(mysql).handle!;
		assert.deepStrictEqual(service.catalog(mysql)?.schemas, ['public']);
		assert.deepStrictEqual(bridge.calls.at(-1)?.params, { sessionId: handle.sessionId, sessionGeneration: 1, kinds: ['schema'], limit: 1000 });
		bridge.answers.set(NyalaRuntimeCommand.DescribeObject, {
			ok: false, runtimeGeneration: 1,
			error: { code: -32002, message: 'offline', data: { kind: 'NETWORK_UNREACHABLE', retryable: true } }
		});
		await assert.rejects(service.describe(handle, { name: 'items', schema: 'inventory' }));
		assert.deepStrictEqual([stateOf(mysql).status, service.catalog(mysql), stateOf(pg).status], ['lost', undefined, 'connected']);
		await service.connect(mysql);
		service.reportConnectionLoss(handle);
		assert.strictEqual(stateOf(mysql).status, 'connected');
		assert.notStrictEqual(stateOf(mysql).handle?.sessionId, handle.sessionId);
	});

	test('MySQL requires its own built-in extension and capability before any credential can be sent', async () => {
		enablePostgreSQL();
		bridge.states.fire({ ...bridge.state, supportsMySQL: true });
		assert.strictEqual(service.canUseMySQL, false);
		await assert.rejects(service.addProfile(MYSQL, 'secret'));
		assert.deepStrictEqual(await secrets.keys(), []);
		enableDriver('mysql');
		assert.strictEqual(service.canUseMySQL, true);
		const id = await service.addProfile(MYSQL, '');
		bridge.states.fire({ generation: 1, status: 'ready', supportsPostgreSQL: true });
		await service.connect(id);
		assert.deepStrictEqual([stateOf(id).status, bridge.calls], ['error', []]);
		assert.strictEqual(service.canUsePostgreSQL, true);
		bridge.states.fire({ generation: 1, status: 'ready', supportsMySQL: true });
		await service.connect(id);
		assert.deepStrictEqual(bridge.calls[0].params, { ...MYSQL.target, password: '' });
	});

	test('changing a stored PostgreSQL profile to MySQL never redirects its credential', async () => {
		enableDriver('mysql');
		enablePostgreSQL();
		const id = await service.addProfile(POSTGRES, 'secret');
		const raw = storage.get(NYALA_PROFILES_STORAGE_KEY, StorageScope.PROFILE, '');
		storage.store(NYALA_PROFILES_STORAGE_KEY, raw.replace('postgresql', 'mysql'), StorageScope.PROFILE, StorageTarget.MACHINE);
		service.dispose();
		service = createService();
		await service.restoreProfiles();
		await service.refreshRuntime();
		await service.connect(id);
		assert.deepStrictEqual([stateOf(id).status, bridge.calls], ['error', []]);
	});

	test('PostgreSQL keeps credentials out of profiles and only sends them to test and open after restart', async () => {
		enablePostgreSQL();
		const id = await service.addProfile(POSTGRES, 'first-input');
		const duplicate = await service.addProfile(POSTGRES, 'replacement-input');
		const raw = storage.get(NYALA_PROFILES_STORAGE_KEY, StorageScope.PROFILE, '');
		assert.deepStrictEqual([duplicate, service.connections.length, (await secrets.keys()).length], [id, 1, 1]);
		assert.ok(!/password|first-input|replacement-input/.test(raw + JSON.stringify(service.connections)));
		service.dispose();
		service = createService();
		await service.restoreProfiles();
		await service.refreshRuntime();
		await service.connect(id);
		const handle = stateOf(id).handle;
		assert.ok(handle);
		const credentials = { ...POSTGRES.target, password: 'replacement-input' };
		const session = { sessionId: handle.sessionId, sessionGeneration: handle.sessionGeneration };
		assert.deepStrictEqual(bridge.calls, [
			{ command: NyalaRuntimeCommand.TestConnection, params: credentials },
			{ command: NyalaRuntimeCommand.OpenConnection, params: credentials },
			{ command: NyalaRuntimeCommand.ListObjects, params: { ...session, limit: 1000, kinds: ['schema'] } },
		]);
		assert.deepStrictEqual(service.catalog(id)?.schemas, ['public']);
		assert.strictEqual(service.catalog(id)?.schemaCursor, 'more_schemas');
		await service.listObjects(handle, ['table'], 'next', 'sales');
		await service.describe(handle, { name: 'items', schema: 'sales' });
		await service.refresh(id);
		assert.deepStrictEqual(bridge.calls.slice(-3).map(call => call.params), [
			{ ...session, kinds: ['table'], cursor: 'next', schema: 'sales', limit: 1000 },
			{ ...session, object: { name: 'items', schema: 'sales' } },
			{ ...session, kinds: ['schema'], limit: 1000 },
		]);
	});

	test('PostgreSQL waits for registration and refuses to send credentials without both connector and runtime support', async () => {
		const registered = new DeferredPromise<boolean>();
		service = createService(registered.p);
		enablePostgreSQL();
		const id = await service.addProfile(POSTGRES, '');
		extensions.length = 0;
		const connecting = service.connect(id);
		await timeout(0);
		assert.deepStrictEqual(bridge.commands(), []);
		enablePostgreSQL();
		await registered.complete(true);
		await connecting;
		assert.deepStrictEqual(bridge.calls[0].params, { ...POSTGRES.target, password: '' });
		await service.disconnect(id);
		bridge.calls.length = 0;
		extensions.length = 0;
		await service.connect(id);
		assert.strictEqual(stateOf(id).status, 'error');
		enablePostgreSQL();
		bridge.states.fire({ generation: 1, status: 'ready' });
		await service.connect(id);
		assert.deepStrictEqual([stateOf(id).status, bridge.commands()], ['error', []]);
	});

	test('concurrent startup reads share one request and never undo a newer runtime capability event', async () => {
		const pending = new DeferredPromise<INyalaRuntimeState>();
		let reads = 0;
		bridge.getState = () => { reads++; return pending.p; };
		const startup = service.refreshRuntime();
		const view = service.refreshRuntime();
		enablePostgreSQL();
		await pending.complete({ generation: 1, status: 'starting' });
		assert.deepStrictEqual(await Promise.all([startup, view]), [bridge.state, bridge.state]);
		assert.strictEqual(reads, 1);
		assert.strictEqual(service.canUsePostgreSQL, true);
	});

	test('a PostgreSQL credential cannot be redirected by changing the host in ordinary profile storage', async () => {
		enablePostgreSQL();
		const id = await service.addProfile(POSTGRES, 'private-input');
		const raw = storage.get(NYALA_PROFILES_STORAGE_KEY, StorageScope.PROFILE, '');
		storage.store(NYALA_PROFILES_STORAGE_KEY, raw.replaceAll('pg.example.test', 'other.example.test'), StorageScope.PROFILE, StorageTarget.MACHINE);
		service.dispose();
		service = createService();
		await service.restoreProfiles();
		await service.refreshRuntime();
		await service.connect(id);
		assert.deepStrictEqual([stateOf(id).status, bridge.commands()], ['error', []]);
	});

	test('restoring PostgreSQL sanitizes extra fields and rejects malformed targets without affecting SQLite', async () => {
		const profile = { profileId: 'p_00000000-0000-4000-8000-000000000001', displayName: POSTGRES.displayName, ...POSTGRES.target };
		const sqlite = storedProfile('p_00000000-0000-4000-8000-000000000002', '/tmp/demo.sqlite');
		const raw = JSON.stringify([
			{ ...profile, password: 'ignored' }, { ...profile, sslMode: 'disable' },
			{ ...profile, host: 'postgresql://invalid' }, { ...profile, readOnly: false }, sqlite
		]);
		storage.store(NYALA_PROFILES_STORAGE_KEY, raw, StorageScope.PROFILE, StorageTarget.MACHINE);
		assert.deepStrictEqual(parseStoredProfiles(raw), [profile, sqlite]);
		await service.restoreProfiles();
		assert.deepStrictEqual(service.connections.map(row => row.profile.target), [POSTGRES.target, PROFILE.target]);
		assert.ok(!storage.get(NYALA_PROFILES_STORAGE_KEY, StorageScope.PROFILE, '').includes('ignored'));
		assert.deepStrictEqual(await secrets.keys(), []);
	});

	test('different PostgreSQL users and database names are independent, and credential errors never enter the profile', async () => {
		enablePostgreSQL();
		const id = await service.addProfile(POSTGRES, 'private-input');
		await service.addProfile({ ...POSTGRES, target: { ...POSTGRES.target, user: 'other' } }, '');
		await service.addProfile({ ...POSTGRES, target: { ...POSTGRES.target, database: 'other' } }, '');
		assert.deepStrictEqual([service.connections.length, (await secrets.keys()).length], [3, 3]);
		bridge.answers.set(NyalaRuntimeCommand.TestConnection, { throws: 'private-input' });
		await service.connect(id);
		assert.strictEqual(stateOf(id).status, 'error');
		assert.ok(!JSON.stringify(stateOf(id)).includes('private-input'));
		secrets.clear();
		bridge.calls.length = 0;
		await service.connect(id);
		assert.deepStrictEqual(bridge.commands(), []);
	});

	test('PostgreSQL loss retires only the affected live session before reopening it', async () => {
		const sqlite = await addProfile();
		await service.connect(sqlite);
		enablePostgreSQL();
		const id = await service.addProfile(POSTGRES, '');
		await service.connect(id);
		const handle = stateOf(id).handle!;
		bridge.calls.length = 0;
		service.reportConnectionLoss(stateOf(sqlite).handle!);
		service.reportConnectionLoss({ ...handle, sessionGeneration: handle.sessionGeneration + 1 });
		service.reportConnectionLoss({ ...handle, runtimeGeneration: handle.runtimeGeneration + 1 });
		assert.deepStrictEqual([stateOf(sqlite).status, stateOf(id).status, bridge.commands()], ['connected', 'connected', []]);

		const closing = bridge.hold(NyalaRuntimeCommand.CloseConnection);
		service.reportConnectionLoss({ ...handle });
		service.reportConnectionLoss(handle);
		assert.deepStrictEqual([stateOf(id).status, stateOf(id).handle, service.catalog(id)], ['lost', undefined, undefined]);
		const reconnecting = service.connect(id);
		await timeout(0);
		assert.deepStrictEqual(bridge.commands(), [NyalaRuntimeCommand.CloseConnection]);
		await closing.complete();
		await reconnecting;
		const replacement = stateOf(id).handle;
		assert.ok(replacement && replacement.sessionId !== handle.sessionId);
		service.reportConnectionLoss(handle);
		assert.strictEqual(stateOf(id).handle, replacement);
		assert.ok(service.catalog(id));
	});

	for (const operation of ['refresh', 'list', 'describe'] as const) {
		test(`PostgreSQL metadata ${operation} reports network loss and closes the affected session`, async () => {
			enablePostgreSQL();
			const id = await service.addProfile(POSTGRES, '');
			await service.connect(id);
			const handle = stateOf(id).handle!;
			const command = operation === 'describe' ? NyalaRuntimeCommand.DescribeObject : NyalaRuntimeCommand.ListObjects;
			bridge.answers.set(command, {
				ok: false, runtimeGeneration: 1,
				error: { code: -32002, message: 'unreachable', data: { kind: 'NETWORK_UNREACHABLE', retryable: true } },
			});
			bridge.calls.length = 0;
			if (operation === 'refresh') {
				await service.refresh(id);
			} else {
				await assert.rejects(operation === 'list'
					? service.listObjects(handle, ['table'], undefined, 'public')
					: service.describe(handle, { name: 'items', schema: 'public' }), { code: -32002 });
			}
			assert.deepStrictEqual([stateOf(id).status, stateOf(id).handle, service.catalog(id)], ['lost', undefined, undefined]);
			assert.deepStrictEqual(bridge.commands(), [command, NyalaRuntimeCommand.CloseConnection]);
		});
	}

	test('connect tests, opens and loads the catalog in that order', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);

		assert.deepStrictEqual(bridge.commands(), [NyalaRuntimeCommand.TestConnection, NyalaRuntimeCommand.OpenConnection, NyalaRuntimeCommand.ListObjects]);
		const state = stateOf(profileId);
		assert.strictEqual(state.status, 'connected');
		assert.deepStrictEqual(state.handle, { profileId, sessionId: 's_1', sessionGeneration: 1, runtimeGeneration: 1 });
		assert.deepStrictEqual(service.catalog(profileId), { tables: ['customers'], views: ['recent_orders'], indexes: ['customers_by_name'] });
	});

	test('a failed test stops the connect before a session is opened', async () => {
		bridge.answers.set(NyalaRuntimeCommand.TestConnection, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32602, message: 'Invalid database', data: { kind: 'INVALID_PARAMS', retryable: false, safeDetail: 'file is not a SQLite database' } },
		});
		const profileId = await addProfile();
		await service.connect(profileId);

		assert.deepStrictEqual(bridge.commands(), [NyalaRuntimeCommand.TestConnection]);
		const state = stateOf(profileId);
		assert.strictEqual(state.status, 'error');
		assert.strictEqual(state.handle, undefined);
		assert.ok(state.error && hasKey(state.error, { data: true }) && state.error.data.kind === 'INVALID_PARAMS');
	});

	test('pinned sessions reject manual disconnect, reconnect and metadata until the transaction releases them', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		const handle = stateOf(profileId).handle!;
		const calls = bridge.calls.length;
		const listener = store.add(service.onWillAccessSession(event => {
			if (event.profileId === profileId) {
				event.veto();
			}
		}));
		await service.disconnect(profileId);
		await service.connect(profileId);
		await service.refresh(profileId);
		await assert.rejects(service.listObjects(handle, ['table']));
		await assert.rejects(service.describe(handle, { name: 'books' }));
		assert.deepStrictEqual([stateOf(profileId).handle, bridge.calls.length], [handle, calls]);
		listener.dispose();
		service.reportConnectionLoss(handle, 'transaction');
		assert.deepStrictEqual([stateOf(profileId).status, service.catalog(profileId), bridge.commands(calls)], ['lost', undefined, [NyalaRuntimeCommand.CloseConnection]]);
	});

	test('disconnect closes the session and clears the catalog', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		await service.disconnect(profileId);

		assert.strictEqual(bridge.calls.at(-1)?.command, NyalaRuntimeCommand.CloseConnection);
		assert.deepStrictEqual(bridge.calls.at(-1)?.params, { sessionId: 's_1', sessionGeneration: 1 });
		assert.strictEqual(stateOf(profileId).status, 'disconnected');
		assert.strictEqual(service.catalog(profileId), undefined);
	});

	test('metadata reads carry the session identity and refuse a stale runtime generation', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		const handle = stateOf(profileId).handle!;

		const listed = await service.listObjects(handle, ['table']);
		assert.strictEqual(listed.objects.length, 3);
		assert.deepStrictEqual(bridge.calls.at(-1)?.params, { sessionId: 's_1', sessionGeneration: 1, kinds: ['table'], limit: 1000 });

		const described = await service.describe(handle, { name: 'customers' });
		assert.strictEqual(described.columns[0].name, 'id');

		// A restart is a new generation; the old handle must not reach the new process.
		bridge.state = { generation: 2, status: 'ready' };
		bridge.states.fire(bridge.state);
		await assert.rejects(() => service.listObjects(handle, ['table']), NyalaRequestError);
	});

	test('metadata pages forward the opaque cursor with the same session and object kind', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		const handle = stateOf(profileId).handle;
		assert.ok(handle);
		const cursor = 'opaque/+view=';
		bridge.answers.set(NyalaRuntimeCommand.ListObjects, {
			ok: true,
			runtimeGeneration: 1,
			result: { objects: [{ name: 'orders', kind: 'view' }], hasMore: true, nextCursor: cursor },
		});
		const first = await service.listObjects(handle, ['view']);
		assert.ok(first.nextCursor);
		await service.listObjects(handle, ['view'], first.nextCursor);

		const params = { sessionId: handle.sessionId, sessionGeneration: handle.sessionGeneration, kinds: ['view'], limit: 1000 };
		assert.deepStrictEqual(bridge.calls.slice(-2).map(call => call.params), [params, { ...params, cursor }]);
	});

	test('a runtime restart marks connections lost and forgets their catalog', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);

		bridge.state = { generation: 2, status: 'ready' };
		bridge.states.fire(bridge.state);

		assert.strictEqual(stateOf(profileId).status, 'lost');
		assert.strictEqual(stateOf(profileId).handle, undefined);
		assert.strictEqual(service.catalog(profileId), undefined);
	});

	test('a failed runtime takes connected and in-flight rows away from the tree', async () => {
		const connected = await addProfile();
		await service.connect(connected);
		const connecting = await addProfile({ displayName: 'other.sqlite', target: { driver: 'sqlite', path: '/tmp/other.sqlite', readOnly: true } });
		const testHeld = bridge.hold(NyalaRuntimeCommand.TestConnection);
		const pending = service.connect(connecting);

		bridge.state = { generation: 1, status: 'failed', reason: 'crashed' };
		bridge.states.fire(bridge.state);
		testHeld.complete();
		await pending;

		assert.deepStrictEqual(
			{ connected: stateOf(connected).status, connecting: stateOf(connecting).status },
			{ connected: 'lost', connecting: 'lost' },
			'a runtime that cannot answer offers no usable session',
		);
	});

	test('an unreadable catalog closes the session it opened instead of leaking it', async () => {
		bridge.answers.set(NyalaRuntimeCommand.ListObjects, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32011, message: 'mismatch', data: { kind: 'PROTOCOL_MISMATCH', retryable: false } },
		});
		const profileId = await addProfile();
		await service.connect(profileId);

		assert.deepStrictEqual(bridge.commands(), [NyalaRuntimeCommand.TestConnection, NyalaRuntimeCommand.OpenConnection, NyalaRuntimeCommand.ListObjects, NyalaRuntimeCommand.CloseConnection]);
		const state = stateOf(profileId);
		assert.strictEqual(state.status, 'error');
		assert.strictEqual(state.handle, undefined, 'a session nobody can use is not left open');
		assert.strictEqual(service.catalog(profileId), undefined);
	});

	test('a catalog the runtime will not close keeps a handle Disconnect can retry', async () => {
		bridge.answers.set(NyalaRuntimeCommand.ListObjects, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32603, message: 'internal', data: { kind: 'INTERNAL', retryable: false } },
		});
		bridge.answers.set(NyalaRuntimeCommand.CloseConnection, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32603, message: 'internal', data: { kind: 'INTERNAL', retryable: false } },
		});
		const profileId = await addProfile();
		await service.connect(profileId);

		const state = stateOf(profileId);
		assert.strictEqual(state.status, 'error');
		assert.deepStrictEqual(state.handle, { profileId, sessionId: 's_1', sessionGeneration: 1, runtimeGeneration: 1 });

		// Disconnect still releases it once the runtime cooperates.
		bridge.answers.delete(NyalaRuntimeCommand.CloseConnection);
		await service.disconnect(profileId);
		assert.strictEqual(stateOf(profileId).status, 'disconnected');
		assert.strictEqual(stateOf(profileId).handle, undefined);
	});

	//#endregion

	//#region Overlapping attempts

	/** Lets the pending attempt reach its held call before the test stages the next event. */
	async function settle(): Promise<void> {
		await timeout(0);
		await timeout(0);
	}

	test('two overlapping connects leave exactly one session, and the other is closed', async () => {
		const profileId = await addProfile();
		const openHeld = bridge.hold(NyalaRuntimeCommand.OpenConnection);
		const first = service.connect(profileId);
		await settle();
		// The second connect starts while the first is waiting for its open reply.
		const second = service.connect(profileId);
		await settle();
		openHeld.complete();
		await Promise.all([first, second]);

		// Both attempts opened a session; the one the superseded attempt opened is closed rather
		// than left unreferenced on a runtime nobody tracks. The reply order is the bridge's, so the
		// assertion is about counts and identity, not about which id came first.
		const state = stateOf(profileId);
		assert.strictEqual(state.status, 'connected');
		const closes = bridge.calls.filter(call => call.command === NyalaRuntimeCommand.CloseConnection);
		assert.deepStrictEqual(closes.map(call => (call.params as { sessionId: string }).sessionId), [state.handle!.sessionId === 's_1' ? 's_2' : 's_1'], 'only the session the row does not own was closed');
		assert.strictEqual(bridge.calls.filter(call => call.command === NyalaRuntimeCommand.OpenConnection).length, 2, 'both attempts opened a session');
	});

	test('a runtime restart during connect resolves to a lost row, not a session', async () => {
		const profileId = await addProfile();
		const openHeld = bridge.hold(NyalaRuntimeCommand.OpenConnection);
		const pending = service.connect(profileId);
		await settle();

		// The restart lands while the open is in flight. The reply that comes back belongs to a
		// process the renderer no longer knows, so its session must be closed.
		bridge.state = { generation: 2, status: 'ready' };
		bridge.states.fire(bridge.state);
		openHeld.complete();
		await pending;

		const state = stateOf(profileId);
		assert.strictEqual(state.status, 'lost');
		assert.strictEqual(state.handle, undefined);
		const closes = bridge.calls.filter(call => call.command === NyalaRuntimeCommand.CloseConnection);
		assert.deepStrictEqual(closes.map(call => (call.params as { sessionId: string }).sessionId), ['s_1'], 'the late session was released');
	});

	test('a disconnect during connect wins and the late session is closed', async () => {
		const profileId = await addProfile();
		const openHeld = bridge.hold(NyalaRuntimeCommand.OpenConnection);
		const connecting = service.connect(profileId);
		await settle();
		const disconnecting = service.disconnect(profileId);
		openHeld.complete();
		await Promise.all([connecting, disconnecting]);

		assert.strictEqual(stateOf(profileId).status, 'disconnected');
		assert.strictEqual(stateOf(profileId).handle, undefined);
		assert.ok(
			bridge.calls.some(call => call.command === NyalaRuntimeCommand.CloseConnection && (call.params as { sessionId?: string }).sessionId === 's_1'),
			'the session the superseded connect opened is closed',
		);
	});

	test('reconnecting closes the old session before opening the next one', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		const before = bridge.calls.length;
		await service.connect(profileId);

		assert.deepStrictEqual(bridge.commands(before), [NyalaRuntimeCommand.CloseConnection, NyalaRuntimeCommand.TestConnection, NyalaRuntimeCommand.OpenConnection, NyalaRuntimeCommand.ListObjects]);
		assert.strictEqual(stateOf(profileId).handle?.sessionId, 's_2');
	});

	test('a reconnect that cannot close the old session keeps it instead of opening a second one', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		bridge.answers.set(NyalaRuntimeCommand.CloseConnection, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32603, message: 'internal', data: { kind: 'INTERNAL', retryable: false } },
		});
		const before = bridge.calls.length;
		await service.connect(profileId);

		assert.deepStrictEqual(bridge.commands(before), [NyalaRuntimeCommand.CloseConnection], 'no second session is opened');
		const state = stateOf(profileId);
		assert.strictEqual(state.status, 'error');
		assert.deepStrictEqual(state.handle, { profileId, sessionId: 's_1', sessionGeneration: 1, runtimeGeneration: 1 });
		assert.ok(state.error?.message.includes('could not be closed'));
	});

	test('a bridge that throws after opening releases the session it opened', async () => {
		const profileId = await addProfile();
		const original = bridge.call.bind(bridge);
		bridge.call = async <T>(command: NyalaRuntimeCommand, params: object): Promise<INyalaRuntimeCallResult<T>> => {
			if (command === NyalaRuntimeCommand.ListObjects) {
				throw new Error('the IPC channel closed');
			}
			return original<T>(command, params);
		};

		await service.connect(profileId);

		const state = stateOf(profileId);
		assert.strictEqual(state.status, 'error');
		assert.strictEqual(state.handle, undefined);
		assert.ok(state.error?.message === 'the IPC channel closed');
		assert.ok(
			bridge.calls.some(call => call.command === NyalaRuntimeCommand.CloseConnection),
			'the session is not left on the runtime',
		);
	});

	test('a structured rejection produces a readable message, not [object Object]', async () => {
		const profileId = await addProfile();
		const structured = { code: -32010, message: 'session gone', data: { kind: 'INVALID_SESSION', retryable: false, safeDetail: 'the session no longer exists' } };
		const original = bridge.call.bind(bridge);
		bridge.call = async <T>(command: NyalaRuntimeCommand, params: object): Promise<INyalaRuntimeCallResult<T>> => {
			if (command === NyalaRuntimeCommand.TestConnection) {
				throw structured;
			}
			return original<T>(command, params);
		};

		await service.connect(profileId);

		const state = stateOf(profileId);
		assert.strictEqual(state.status, 'error');
		assert.deepStrictEqual(state.error, structured, 'the structured error survives for the UI to branch on');
	});

	//#endregion

	//#region Profile identity

	test('a profile gets a stable id that does not depend on its path', async () => {
		const profileId = await addProfile();
		assert.match(profileId, PROFILE_ID_PATTERN);
		assert.ok(!profileId.includes('tmp'), 'the id carries no path text');
		assert.ok(!profileId.includes('demo'), 'the id carries no file name');
	});

	test('two paths that a lossy scheme would merge keep distinct ids', async () => {
		// The old scheme replaced every non-alphanumeric character with `_`, so these two paths
		// produced the same id and the second profile silently replaced the first.
		const first = await addProfile({ displayName: 'a-b', target: { driver: 'sqlite', path: '/data/a-b.sqlite', readOnly: true } });
		const second = await addProfile({ displayName: 'a/b', target: { driver: 'sqlite', path: '/data/a/b.sqlite', readOnly: true } });

		assert.notStrictEqual(first, second);
		assert.strictEqual(service.connections.length, 2);
		assert.deepStrictEqual(service.connections.map(({ profile }) => profile.target.driver === 'sqlite' && profile.target.path), ['/data/a-b.sqlite', '/data/a/b.sqlite']);
	});

	test('adding the same path twice returns the existing identity and adds no row', async () => {
		const first = await addProfile();
		const second = await addProfile();

		assert.strictEqual(second, first);
		assert.strictEqual(service.connections.length, 1);
	});

	test('the same file name in two directories is two profiles', async () => {
		const first = await addProfile({ displayName: 'demo.sqlite', target: { driver: 'sqlite', path: '/one/demo.sqlite', readOnly: true } });
		const second = await addProfile({ displayName: 'demo.sqlite', target: { driver: 'sqlite', path: '/two/demo.sqlite', readOnly: true } });

		assert.notStrictEqual(first, second);
		assert.deepStrictEqual(service.connections.map(state => state.profile.displayName), ['demo.sqlite', 'demo.sqlite']);
	});

	test('two profiles stay independent through connect and disconnect', async () => {
		const first = await addProfile({ displayName: 'one', target: { driver: 'sqlite', path: '/one.sqlite', readOnly: true } });
		const second = await addProfile({ displayName: 'two', target: { driver: 'sqlite', path: '/two.sqlite', readOnly: true } });
		await service.connect(first);
		await service.connect(second);
		await service.disconnect(first);

		assert.strictEqual(stateOf(first).status, 'disconnected');
		assert.strictEqual(stateOf(second).status, 'connected');
		assert.notStrictEqual(stateOf(second).handle?.sessionId, undefined);
	});

	test('profiles survive a restart of the service with their identity, and sessions do not', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);

		// A reload builds a new service over the same storage; the row comes back disconnected.
		service.dispose();
		service = createService();
		await service.restoreProfiles();

		const restored = service.connections.find(state => state.profile.profileId === profileId);
		assert.ok(restored, 'the id is stable across windows');
		assert.strictEqual(restored.status, 'disconnected');
		assert.strictEqual(restored.handle, undefined);
		assert.deepStrictEqual(restored.profile.target, PROFILE.target);
	});

	test('a second restore does not replace a live row or forget its session', async () => {
		storage.store(NYALA_PROFILES_STORAGE_KEY, JSON.stringify([storedProfile('p_00000000-0000-4000-8000-000000000001', '/tmp/demo.sqlite')]), StorageScope.PROFILE, StorageTarget.USER);
		await service.restoreProfiles();
		const profileId = service.connections[0].profile.profileId;
		await service.connect(profileId);

		await service.restoreProfiles();

		assert.strictEqual(service.connections.length, 1);
		assert.strictEqual(stateOf(profileId).status, 'connected');
		assert.ok(stateOf(profileId).handle);
	});

	test('legacy path-derived ids are re-keyed once and the new id is written back', async () => {
		const legacy = [
			{ profileId: 'p__data_a_b_sqlite', displayName: 'a-b', path: '/data/a-b.sqlite', readOnly: true },
			{ profileId: 'p__data_a_b_sqlite', displayName: 'a/b', path: '/data/a/b.sqlite', readOnly: true },
		];
		storage.store(NYALA_PROFILES_STORAGE_KEY, JSON.stringify(legacy), StorageScope.PROFILE, StorageTarget.USER);

		await service.restoreProfiles();

		const ids = service.connections.map(state => state.profile.profileId);
		assert.strictEqual(new Set(ids).size, 2, 'a colliding legacy id cannot merge two paths');
		for (const id of ids) {
			assert.match(id, PROFILE_ID_PATTERN);
		}
		const written = parseStoredProfiles(storage.get(NYALA_PROFILES_STORAGE_KEY, StorageScope.PROFILE, ''));
		assert.deepStrictEqual(written.map(entry => entry.profileId), ids, 'the migration is persisted');
	});

	test('an already migrated store is not rewritten on every restore', async () => {
		const profileId = await addProfile();
		const before = storage.get(NYALA_PROFILES_STORAGE_KEY, StorageScope.PROFILE, '');
		service.dispose();

		service = createService();
		await service.restoreProfiles();

		assert.strictEqual(service.connections[0].profile.profileId, profileId);
		assert.strictEqual(storage.get(NYALA_PROFILES_STORAGE_KEY, StorageScope.PROFILE, ''), before, 'a stable store is left alone');
	});

	test('a profile becomes a disconnected row and adds no session', async () => {
		const before = bridge.calls.length;
		const profileId = await addProfile({ displayName: 'x.sqlite', target: { driver: 'sqlite', path: '/tmp/x.sqlite', readOnly: true } });
		assert.strictEqual(stateOf(profileId).status, 'disconnected');
		assert.strictEqual(stateOf(profileId).handle, undefined);
		assert.strictEqual(bridge.calls.length, before, 'adding a profile talks to no runtime');
	});

	test('stored profiles are parsed defensively', () => {
		assert.deepStrictEqual(parseStoredProfiles(undefined), []);
		assert.deepStrictEqual(parseStoredProfiles('not json'), []);
		assert.deepStrictEqual(parseStoredProfiles('{"a":1}'), []);
		assert.deepStrictEqual(
			parseStoredProfiles(JSON.stringify([{ profileId: 'p_1', displayName: 'a', path: '/a', readOnly: true }, { profileId: 1 }])),
			[{ profileId: 'p_1', displayName: 'a', path: '/a', readOnly: true }],
		);
	});

	//#endregion

	//#region Refresh

	test('a partial mixed catalog is replaced by a complete catalog on refresh', async () => {
		const profileId = await addProfile();
		bridge.answers.set(NyalaRuntimeCommand.ListObjects, {
			ok: true,
			runtimeGeneration: 1,
			result: { objects: [{ name: 'customers', kind: 'table' }], hasMore: true, nextCursor: 'mixed' },
		});
		await service.connect(profileId);
		assert.deepStrictEqual(service.catalog(profileId), { tables: ['customers'], views: [], indexes: [], partial: true });

		bridge.answers.delete(NyalaRuntimeCommand.ListObjects);
		await service.refresh(profileId);
		assert.deepStrictEqual(service.catalog(profileId), { tables: ['customers'], views: ['recent_orders'], indexes: ['customers_by_name'] });
		const params = { sessionId: 's_1', sessionGeneration: 1, limit: 1000 };
		assert.deepStrictEqual(bridge.calls.filter(call => call.command === NyalaRuntimeCommand.ListObjects).map(call => call.params), [params, params]);
	});

	test('refresh reloads the catalog of connected profiles only', async () => {
		const profileId = await addProfile();
		const before = bridge.calls.length;
		await service.refresh(profileId);
		assert.strictEqual(bridge.calls.length, before, 'a disconnected profile is not queried');
		await service.connect(profileId);
		const connected = bridge.calls.length;
		await service.refresh(profileId);
		assert.strictEqual(bridge.calls.length, connected + 1);
		assert.strictEqual(bridge.calls[bridge.calls.length - 1].command, NyalaRuntimeCommand.ListObjects);
	});

	test('a refresh that overlaps a disconnect cannot restore the old catalog', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		const listHeld = bridge.hold(NyalaRuntimeCommand.ListObjects);
		const refreshing = service.refresh(profileId);
		await service.disconnect(profileId);
		listHeld.complete();
		await refreshing;

		assert.strictEqual(stateOf(profileId).status, 'disconnected');
		assert.strictEqual(service.catalog(profileId), undefined, 'a superseded refresh commits nothing');
	});

	test('a metadata failure keeps the session, because the session did not fail', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		const opened = stateOf(profileId).handle;
		bridge.answers.set(NyalaRuntimeCommand.ListObjects, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32011, message: 'mismatch', data: { kind: 'PROTOCOL_MISMATCH', retryable: false } },
		});
		const closesBefore = bridge.commands().filter(command => command === NyalaRuntimeCommand.CloseConnection).length;
		await service.refresh(profileId);

		assert.deepStrictEqual({
			status: stateOf(profileId).status,
			catalog: service.catalog(profileId),
			handleKept: stateOf(profileId).handle?.sessionId,
			closes: bridge.commands().filter(command => command === NyalaRuntimeCommand.CloseConnection).length - closesBefore,
		}, {
			status: 'error',
			catalog: undefined,
			handleKept: opened?.sessionId,
			closes: 0,
		}, 'the runtime never said the session is gone, so no close is sent and the handle is kept');
	});

	test('a refresh whose bridge call throws keeps the session and lets the caller see the failure', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		const opened = stateOf(profileId).handle;
		bridge.answers.set(NyalaRuntimeCommand.ListObjects, { throws: 'IPC channel closed' });

		// A rejected bridge call is not an RPC answer, so it is not logged as a connection error:
		// it propagates, and the row is left holding the session it had.
		await assert.rejects(() => service.refresh(profileId), /IPC channel closed/);

		assert.deepStrictEqual({
			status: stateOf(profileId).status,
			handleKept: stateOf(profileId).handle?.sessionId,
			catalog: service.catalog(profileId),
			closes: bridge.commands().filter(command => command === NyalaRuntimeCommand.CloseConnection).length,
		}, { status: 'connected', handleKept: opened?.sessionId, catalog: { tables: ['customers'], views: ['recent_orders'], indexes: ['customers_by_name'] }, closes: 0 });
	});

	test('a refresh that learns the session is gone closes it and forgets the handle', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		bridge.answers.set(NyalaRuntimeCommand.ListObjects, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32603, message: 'no such session', data: { kind: 'INVALID_SESSION', retryable: false } },
		});

		await service.refresh(profileId);

		assert.deepStrictEqual({
			status: stateOf(profileId).status,
			handle: stateOf(profileId).handle,
			closes: bridge.commands().filter(command => command === NyalaRuntimeCommand.CloseConnection).length,
		}, { status: 'error', handle: undefined, closes: 1 }, 'a session the runtime says is gone is closed and dropped');
	});

	test('a refresh that cannot close a session it believes is gone keeps it closeable', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		bridge.answers.set(NyalaRuntimeCommand.ListObjects, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32603, message: 'no such session', data: { kind: 'INVALID_SESSION', retryable: false } },
		});
		bridge.answers.set(NyalaRuntimeCommand.CloseConnection, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32603, message: 'busy', data: { kind: 'RESOURCE_LIMIT', retryable: true } },
		});

		await service.refresh(profileId);

		assert.deepStrictEqual({
			status: stateOf(profileId).status,
			handle: stateOf(profileId).handle?.sessionId,
		}, { status: 'error', handle: 's_1' }, 'the only reference to the live session is not dropped');
	});

	test('reconnecting after a failed refresh closes the old session before opening another', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		bridge.answers.set(NyalaRuntimeCommand.ListObjects, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32011, message: 'mismatch', data: { kind: 'PROTOCOL_MISMATCH', retryable: false } },
		});
		await service.refresh(profileId);
		const before = bridge.calls.length;

		bridge.answers.delete(NyalaRuntimeCommand.ListObjects);
		await service.connect(profileId);

		assert.deepStrictEqual(bridge.commands(before), [
			NyalaRuntimeCommand.CloseConnection,
			NyalaRuntimeCommand.TestConnection,
			NyalaRuntimeCommand.OpenConnection,
			NyalaRuntimeCommand.ListObjects,
		], 'the unusable session is retired before a new one is tested and opened');
		assert.strictEqual(stateOf(profileId).status, 'connected');
	});

	test('a reconnect whose old session will not close opens no second session', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		const opened = stateOf(profileId).handle;
		bridge.answers.set(NyalaRuntimeCommand.CloseConnection, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32603, message: 'busy', data: { kind: 'RESOURCE_LIMIT', retryable: true } },
		});
		const before = bridge.calls.length;

		await service.connect(profileId);

		assert.deepStrictEqual({
			commands: bridge.commands(before),
			status: stateOf(profileId).status,
			handle: stateOf(profileId).handle?.sessionId,
			openedNow: opened?.sessionId,
		}, {
			commands: [NyalaRuntimeCommand.CloseConnection],
			status: 'error',
			handle: opened?.sessionId,
			openedNow: opened?.sessionId,
		}, 'no TestConnection/OpenConnection is sent while a session is unaccounted for');
	});

	test('Disconnect retries a session a failed close left behind', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		const opened = stateOf(profileId).handle;
		bridge.answers.set(NyalaRuntimeCommand.CloseConnection, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32603, message: 'busy', data: { kind: 'RESOURCE_LIMIT', retryable: true } },
		});
		await service.disconnect(profileId);
		assert.strictEqual(stateOf(profileId).status, 'error', 'the failed close is visible');

		bridge.answers.delete(NyalaRuntimeCommand.CloseConnection);
		await service.disconnect(profileId);

		assert.deepStrictEqual({
			status: stateOf(profileId).status,
			handle: stateOf(profileId).handle,
			closedSession: opened?.sessionId,
		}, { status: 'disconnected', handle: undefined, closedSession: 's_1' }, 'the retry closes the session the first attempt could not');
	});

	test('a connect superseded while the runtime was opening leaves no untracked session', async () => {
		const profileId = await addProfile();
		const openHeld = bridge.hold(NyalaRuntimeCommand.OpenConnection);
		const first = service.connect(profileId);
		await settle();

		// A second connect supersedes the first while the runtime is still opening its session.
		bridge.answers.set(NyalaRuntimeCommand.CloseConnection, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32603, message: 'busy', data: { kind: 'RESOURCE_LIMIT', retryable: true } },
		});
		const second = service.connect(profileId);
		openHeld.complete();
		await Promise.all([first, second]);

		const closes = bridge.commands().filter(command => command === NyalaRuntimeCommand.CloseConnection).length;
		const opened = bridge.calls.filter(call => call.command === NyalaRuntimeCommand.OpenConnection).map(call => call);
		assert.deepStrictEqual({
			status: stateOf(profileId).status,
			opens: opened.length,
			closes,
			handleIsSecondSession: stateOf(profileId).handle?.sessionId === 's_2',
		}, {
			status: 'connected',
			opens: 2,
			closes: 1,
			handleIsSecondSession: true,
		}, 'the second attempt owns the row, and the session the superseded one opened was closed exactly once');
	});

	test('a runtime restart retires sessions that could not be closed', async () => {
		const profileId = await addProfile();
		await service.connect(profileId);
		bridge.answers.set(NyalaRuntimeCommand.CloseConnection, {
			ok: false,
			runtimeGeneration: 1,
			error: { code: -32603, message: 'busy', data: { kind: 'RESOURCE_LIMIT', retryable: true } },
		});
		await service.disconnect(profileId);
		assert.strictEqual(stateOf(profileId).status, 'error');

		// The runtime that knew that session is gone; a new one must not inherit the retry list.
		bridge.state = { generation: 2, status: 'ready' };
		bridge.states.fire(bridge.state);
		bridge.answers.delete(NyalaRuntimeCommand.CloseConnection);
		await service.connect(profileId);

		assert.deepStrictEqual({
			commands: bridge.commands().slice(-3),
			status: stateOf(profileId).status,
		}, {
			commands: [NyalaRuntimeCommand.TestConnection, NyalaRuntimeCommand.OpenConnection, NyalaRuntimeCommand.ListObjects],
			status: 'connected',
		}, 'no CloseConnection is sent to a runtime that never knew the old session');
	});

	//#endregion

	//#region Dispose

	test('disposing the service stops committing replies to a dead row set', async () => {
		const profileId = await addProfile();
		const listHeld = bridge.hold(NyalaRuntimeCommand.ListObjects);
		const connecting = service.connect(profileId);
		service.dispose();
		listHeld.complete();
		await connecting;
		// Nothing observes a disposed service any more; a settle here is enough, and the deferred
		// reply must not throw into an unhandled rejection.
		await timeout(0);
	});

	//#endregion
});
