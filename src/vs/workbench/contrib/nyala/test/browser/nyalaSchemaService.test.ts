/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Event } from '../../../../../base/common/event.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { INyalaSchemaChangeParams, INyalaSchemaChangeResult, NYALA_ERROR_KINDS } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaRuntimeCallResult, NyalaRuntimeCommand } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { NyalaSchemaService } from '../../connections/browser/nyalaSchemaService.js';
import { INyalaConnectionService, INyalaRuntimeBridge } from '../../connections/common/nyalaConnectionService.js';
import { INyalaSchemaTarget, NyalaSchemaChange } from '../../connections/common/nyalaSchemaService.js';
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { INyalaQueryExecutionService } from '../../query/common/nyalaQueryExecutionService.js';
import { NyalaTransactions } from '../../query/common/nyalaTransactions.js';
import { INyalaWriteService } from '../../query/common/nyalaWrites.js';

suite('Nyala schema changes', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const token = CancellationToken.None;
	const handle = { profileId: 'p_one', sessionId: 's_one', sessionGeneration: 1, runtimeGeneration: 2 };
	const target: INyalaSchemaTarget = { handle, driver: 'sqlite', profileName: 'Test', schema: 'main' };
	const change: NyalaSchemaChange = { operation: 'renameTable', schema: 'main', table: 'one', newName: 'two' };
	const sql = 'ALTER TABLE "main"."one" RENAME TO "two"';
	type Reply = INyalaRuntimeCallResult<INyalaSchemaChangeResult>;

	function setup() {
		const calls: INyalaSchemaChangeParams[] = [];
		const profile = { profileId: handle.profileId, displayName: 'Test', group: '', target: { driver: 'sqlite' as const, path: '/test.db', readOnly: true as const } };
		const row = { profile, handle: { ...handle }, status: 'connected' as const };
		const state = {
			busy: false, lost: false, refresh: true, cancelled: false,
			reply: undefined as Reply | undefined,
			beforeApproval: () => { },
			beforeRefresh: async () => { },
			catalog: { tables: ['one'], views: [], indexes: [] }
		};
		const connections = new class extends mock<INyalaConnectionService>() {
			override readonly connections = [row];
			override readonly runtimeState = { status: 'ready' as const, generation: 2, supportsSchemaChanges: true, supportsWrites: true };
			override readonly onWillAccessSession = Event.None;
			override catalog() { return state.catalog; }
			override async refresh() {
				await state.beforeRefresh();
				if (state.refresh) {
					state.catalog = { ...state.catalog, tables: ['two'] };
				}
			}
			override reportConnectionLoss() { state.lost = true; }
		}();
		const bridge = new class extends mock<INyalaRuntimeBridge>() {
			override async call<T>(command: NyalaRuntimeCommand, params: INyalaSchemaChangeParams): Promise<INyalaRuntimeCallResult<T>> {
				assert.strictEqual(command, NyalaRuntimeCommand.SchemaChange);
				calls.push(params);
				const reply: Reply = state.reply ?? { ok: true, runtimeGeneration: 2, result: { sql, destructive: true, implicitCommit: false, state: params.mode === 'preview' ? 'preview' : 'applied' } };
				return reply as INyalaRuntimeCallResult<T>;
			}
		}();
		const writes = new class extends mock<INyalaWriteService>() {
			override async chooseEnvironment() { state.beforeApproval(); return state.cancelled ? undefined : 'test' as const; }
		}();
		const contexts = new class extends mock<INyalaQueryContextService>() {
			override readonly transactions = new class extends mock<NyalaTransactions>() {
				override canRestore() { return !state.busy; }
			}();
		}();
		const queries = new class extends mock<INyalaQueryExecutionService>() { override readonly executions = []; }();
		const editors = new class extends mock<IEditorService>() { override get editors() { return []; } }();
		const lifecycle = new class extends mock<ILifecycleService>() { override readonly onBeforeShutdown = Event.None; }();
		const service = store.add(new NyalaSchemaService(connections, bridge, contexts, queries, writes, editors, lifecycle));
		return { service, calls, state, row };
	}

	test('only the reviewed plan can be applied once and the catalog is refreshed', async () => {
		const { service, calls, state } = setup();
		const plan = await service.preview(target, change, token);
		assert.strictEqual(calls[0].confirmed, undefined);
		await assert.rejects(service.apply(target, { ...change, newName: 'other' }, plan, token));
		await assert.rejects(service.apply(target, change, { ...plan }, token));
		assert.strictEqual(calls.length, 1);
		assert.strictEqual(await service.apply(target, change, plan, token), 'applied');
		assert.strictEqual(calls[1].expectedSql, sql);
		assert.strictEqual(calls[1].ownerId, calls[0].ownerId);
		assert.strictEqual(calls[1].environment, 'test');
		assert.strictEqual(calls[1].confirmed, true);
		assert.deepStrictEqual(state.catalog.tables, ['two']);
		await assert.rejects(service.apply(target, change, plan, token));
	});

	test('rechecks the session, catalog, transaction and normalized group after the environment prompt', async () => {
		for (const mutation of ['handle', 'catalog', 'busy', 'group']) {
			const { service, row, calls, state } = setup();
			const plan = await service.preview(target, change, token);
			state.beforeApproval = () => {
				switch (mutation) {
					case 'handle': row.handle.sessionGeneration++; break;
					case 'catalog': state.catalog = { ...state.catalog }; break;
					case 'busy': state.busy = true; break;
					case 'group': row.profile.group = '\uff30rod'; break;
				}
			};
			await assert.rejects(service.apply(target, change, plan, token));
			assert.strictEqual(calls.length, 1);
		}
	});

	test('cancellation before dispatch and staying read-only never apply a plan', async () => {
		const { service, calls, state } = setup();
		const plan = await service.preview(target, change, token);
		state.cancelled = true;
		assert.strictEqual(await service.apply(target, change, plan, token), 'cancelled');
		const source = store.add(new CancellationTokenSource());
		state.cancelled = false;
		state.beforeApproval = () => source.cancel();
		assert.strictEqual(await service.apply(target, change, plan, source.token), 'cancelled');
		assert.strictEqual(calls.length, 1);
	});

	test('a lost reply retires the handle and never replays the change', async () => {
		const { service, calls, state } = setup();
		const plan = await service.preview(target, change, token);
		const { kind, code, retryable } = NYALA_ERROR_KINDS.RUNTIME_LOST;
		state.reply = { ok: false, runtimeGeneration: 2, sent: true, answered: false, error: { code, message: 'lost', data: { kind, retryable } } };
		assert.strictEqual(await service.apply(target, change, plan, token), 'unknown');
		assert.ok(state.lost);
		await assert.rejects(service.apply(target, change, plan, token));
		assert.strictEqual(calls.length, 2);
	});

	test('a successful change retires other reviews even while refresh is pending or fails', async () => {
		const { service, state, calls } = setup();
		const first = await service.preview(target, change, token);
		const second = await service.preview(target, change, token);
		const started = new DeferredPromise<void>();
		const finish = new DeferredPromise<void>();
		state.refresh = false;
		state.beforeRefresh = async () => {
			await started.complete();
			await finish.p;
		};
		const applying = service.apply(target, change, first, token);
		await started.p;
		try {
			await assert.rejects(service.apply(target, change, second, token));
			await assert.rejects(service.preview(target, change, token));
		} finally {
			await finish.complete();
		}
		assert.strictEqual(await applying, 'refreshFailed');
		await assert.rejects(service.apply(target, change, second, token));
		assert.strictEqual(calls.length, 3);
		state.catalog = { ...state.catalog };
		await service.preview(target, change, token);
	});
});
