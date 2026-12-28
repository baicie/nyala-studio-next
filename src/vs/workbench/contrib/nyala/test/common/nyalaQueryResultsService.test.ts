/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { INyalaConnectionService } from '../../connections/common/nyalaConnectionService.js';
import { INyalaExecutionRecord } from '../../query/common/nyalaQueryExecution.js';
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { NyalaQueryEditorInput } from '../../query/common/nyalaQueryEditorInput.js';
import { INyalaQueryExecutionService, INyalaResultLease, INyalaResultPage, INyalaRunOptions, NyalaExecutionStartResult } from '../../query/common/nyalaQueryExecutionService.js';
import { NyalaQueryResultsService } from '../../query/common/nyalaQueryResultsService.js';
import { INyalaRuntimeState } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';

class FakeEditorService extends Disposable {
	private readonly onDidActive = this._register(new Emitter<unknown>());
	readonly onDidActiveEditorChange = this.onDidActive.event;
	activeEditor: EditorInput | undefined;

	setActive(editor: EditorInput | undefined): void {
		this.activeEditor = editor;
		this.onDidActive.fire(undefined);
	}
}

class FakeExecutionService extends Disposable {
	readonly _serviceBrand: undefined;
	readonly onDidChangeExecutionEmitter = this._register(new Emitter<INyalaExecutionRecord>());
	readonly onDidChangeExecution = this.onDidChangeExecutionEmitter.event;
	readonly leases: FakeLease[] = [];
	readonly statements: string[] = [];
	start?: (statement: string) => INyalaExecutionRecord;
	async execute(queryId: string, sql: string, mode: string, options: INyalaRunOptions): Promise<NyalaExecutionStartResult> {
		assert.ok(options.script);
		assert.strictEqual(mode, 'statement');
		this.statements.push(sql);
		const record = this.start!(sql);
		record.snapshot = { ...record.snapshot, queryId, scriptId: options.script.id };
		this.fire(record);
		return { ok: true, record };
	}
	readonly pages: DeferredPromise<INyalaResultPage>[] = [];
	readonly executions = new Map<string, INyalaExecutionRecord>();

	fire(record: INyalaExecutionRecord): void {
		this.executions.set(record.snapshot.queryId, record);
		this.onDidChangeExecutionEmitter.fire(record);
	}

	getExecution(queryId: string): INyalaExecutionRecord | undefined {
		return this.executions.get(queryId);
	}

	getExecutionById(executionId: string): INyalaExecutionRecord | undefined {
		return [...this.executions.values()].find(record => record.executionId === executionId);
	}

	acquireResult(executionId: string, resultId: string): INyalaResultLease | undefined {
		if (![...this.executions.values()].some(record => record.executionId === executionId && record.resultIds.includes(resultId))) {
			return undefined;
		}
		const lease = new FakeLease(executionId, resultId);
		this.leases.push(lease);
		return lease;
	}

	available = true;

	hasExportBinding(): boolean { return this.available; }
	canExport(): boolean { return this.available; }

	readonly cursors: (string | null)[] = [];
	readonly cancellations: string[] = [];

	async cancel(executionId: string): Promise<void> {
		this.cancellations.push(executionId);
	}

	fetchPage(_lease: INyalaResultLease, cursor: string | null): Promise<INyalaResultPage> {
		this.cursors.push(cursor);
		const page = new DeferredPromise<INyalaResultPage>();
		this.pages.push(page);
		return page.p;
	}
}

class FakeLease implements INyalaResultLease {
	isDisposed = false;

	constructor(readonly executionId: string, readonly resultId: string, readonly runtimeGeneration = 1) { }

	dispose(): void {
		this.isDisposed = true;
	}
}

class FakeContextService extends Disposable {
	readonly bindingChange = this._register(new Emitter<void>());
	readonly binding = { profileName: 'fixture-a.sqlite', readOnly: true };
	readonly context = { onDidChangeBinding: this.bindingChange.event, readOnly: true, binding: this.binding, canExecute: () => true };
	get() { return this.context; }

	readonly onDidReleaseEmitter = this._register(new Emitter<string>());
	readonly onDidRelease = this.onDidReleaseEmitter.event;
}

class FakeConnectionService extends Disposable {
	runtimeState: INyalaRuntimeState = { generation: 1, status: 'ready' };
	readonly onDidChangeConnections = Event.None;
	readonly onDidChangeRuntimeEmitter = this._register(new Emitter<INyalaRuntimeState>());
	readonly onDidChangeRuntime = this.onDidChangeRuntimeEmitter.event;
}

suite('Nyala query results service', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let editorService: FakeEditorService;
	let executionService: FakeExecutionService;
	let contextService: FakeContextService;
	let connectionService: FakeConnectionService;

	setup(() => {
		editorService = store.add(new FakeEditorService());
		executionService = store.add(new FakeExecutionService());
		contextService = store.add(new FakeContextService());
		connectionService = store.add(new FakeConnectionService());
	});

	function createModel(): NyalaQueryResultsService {
		return store.add(new NyalaQueryResultsService(
			editorService as unknown as IEditorService,
			executionService as unknown as INyalaQueryExecutionService,
			contextService as unknown as INyalaQueryContextService,
			connectionService as unknown as INyalaConnectionService,
		));
	}

	function input(queryId: string, connectionName = 'fixture-a.sqlite'): NyalaQueryEditorInput {
		const input = Object.create(NyalaQueryEditorInput.prototype) as NyalaQueryEditorInput;
		Object.defineProperty(input, 'queryId', { value: queryId });
		input.getName = () => `Query ${queryId}`;
		input.getContext = () => ({ binding: { profileName: connectionName } } as never);
		return input;
	}

	function execution(queryId: string, requestId: string, resultIds: readonly string[] = []): INyalaExecutionRecord {
		return {
			requestId,
			executionId: resultIds[0] ? `ex_${resultIds[0].slice(3)}` : undefined,
			snapshot: {
				queryId,
				profileId: 'p_a',
				profileName: 'fixture-a.sqlite',
				sessionId: 's_a',
				sessionGeneration: 1,
				runtimeGeneration: 1,
				sql: 'SELECT 1 AS n;',
				mode: 'statement',
				readOnly: true,
				startedAt: 0,
			},
			state: 'completed',
			sequence: 2,
			stateEpoch: 2,
			resultIds: [...resultIds],
			abandoned: false,
		};
	}

	function page(value: string): INyalaResultPage {
		return {
			columns: [{ ordinal: 0, name: 'n', nativeType: 'INTEGER' }],
			rows: [[{ type: 'int64', text: value }]],
			hasMore: false,
			nextCursor: null,
		};
	}

	async function flush(): Promise<void> {
		await Promise.resolve();
		await Promise.resolve();
	}

	test('scripts preserve each result, release the old page and keep per-step errors', async () => {
		const query = input('q_batch', 'fixture-a.sqlite');
		editorService.setActive(query);
		const model = createModel();
		executionService.start = sql => {
			const index = executionService.statements.length;
			const record = execution('q_batch', 'rq' + index, ['rs_' + index]);
			if (sql === 'bad;') {
				record.state = 'failed';
				record.resultIds.length = 0;
				record.error = { code: -32001, message: 'syntax error', data: { kind: 'SQL_SYNTAX', retryable: false } };
			}
			return record;
		};
		const running = model.runScript('q_batch', 'SELECT \';\'; bad; SELECT 3', true);
		await flush();
		const initial = model.active.script!;
		assert.deepStrictEqual(executionService.statements, ['SELECT \';\';']);
		await executionService.pages[0].complete(page('1'));
		for (let i = 0; i < 12 && executionService.pages.length < 2; i++) {
			await flush();
		}
		await executionService.pages[1].complete(page('3'));
		await running;
		assert.deepStrictEqual(executionService.statements, ['SELECT \';\';', 'bad;', 'SELECT 3']);
		assert.ok(executionService.leases.every(lease => lease.isDisposed));
		assert.deepStrictEqual(model.active.script?.steps.map(step => step.status), ['completed', 'failed', 'completed']);
		assert.deepStrictEqual(initial.steps.map(step => step.status), ['running', 'pending', 'pending']);
		assert.strictEqual(initial.id, model.active.script?.id);
		assert.ok(model.active.script?.steps.every(step => !Object.hasOwn(step, 'rows') && !Object.hasOwn(step, 'columns')));
		model.selectStatement(0);
		assert.deepStrictEqual(model.active.rows, page('1').rows);
		model.selectStatement(1);
		assert.match(model.active.message!, /SQL_SYNTAX/);
		model.selectStatement(2);
		assert.deepStrictEqual(model.active.rows, page('3').rows);
		contextService.bindingChange.fire();
		assert.strictEqual(model.active.script, undefined);
	});

	test('scripts refuse ambiguous input and stop before starting the next statement on failure', async () => {
		editorService.setActive(input('q_batch', 'fixture-a.sqlite'));
		const model = createModel();
		executionService.start = () => ({ ...execution('q_batch', 'rq'), state: 'failed' });
		assert.ok(await model.runScript('q_batch', 'SELECT 1; SELECT \'oops', false));
		assert.ok(await model.runScript('q_batch', 'SELECT 1; SELECT ?', false));
		assert.deepStrictEqual(executionService.statements, []);
		await model.runScript('q_batch', 'SELECT missing; SELECT 2', false);
		assert.deepStrictEqual(executionService.statements, ['SELECT missing;']);
		assert.deepStrictEqual(model.active.script?.steps.map(step => step.status), ['failed', 'skipped']);
	});

	test('script cancellation stops the active execution and never dispatches its successor', async () => {
		editorService.setActive(input('q_batch', 'fixture-a.sqlite'));
		const model = createModel();
		const record = execution('q_batch', 'rq');
		record.state = 'running';
		record.executionId = 'ex_1';
		executionService.start = () => record;
		const run = model.runScript('q_batch', 'SELECT 1; SELECT 2', true);
		await flush();
		await model.cancelActive();
		assert.deepStrictEqual(executionService.cancellations, ['ex_1']);
		record.state = 'cancelled';
		executionService.fire(record);
		await run;
		assert.deepStrictEqual(model.active.script?.steps.map(step => step.status), ['cancelled', 'skipped']);
		assert.deepStrictEqual(executionService.statements, ['SELECT 1;']);
	});

	test('the script preview budget is shared between statements and cannot pull extra pages', async () => {
		editorService.setActive(input('q_batch'));
		const model = createModel();
		const sql = 'SELECT 1;'.repeat(64);
		assert.ok(await model.runScript('q_batch', sql + 'SELECT 2', false));
		executionService.start = () => {
			const index = executionService.statements.length;
			return execution('q_batch', 'rq' + index, index === 1 ? ['rs_1'] : []);
		};
		const run = model.runScript('q_batch', sql, false);
		await flush();
		await executionService.pages[0].complete({
			...page('1'),
			rows: [[{ type: 'int64', text: '1' }], [{ type: 'string', value: 'x'.repeat(132000) }]],
			hasMore: true, nextCursor: 'more',
		});
		await run;
		assert.strictEqual(executionService.statements.length, 64);
		assert.deepStrictEqual(executionService.cursors, [null]);
		assert.strictEqual(executionService.leases[0].isDisposed, true);
		model.selectStatement(0);
		assert.deepStrictEqual(model.active.rows, page('1').rows);
		assert.ok(model.active.message);
	});

	test('a refused start cannot reuse the completed record for the previous statement', async () => {
		editorService.setActive(input('q_batch'));
		const model = createModel();
		executionService.start = () => execution('q_batch', 'rq');
		const first = executionService.execute.bind(executionService);
		executionService.execute = async (...args) => executionService.statements.length ? { ok: false, message: 'refused' } : first(...args);
		await model.runScript('q_batch', 'SELECT 1; SELECT 2; SELECT 3', true);
		assert.deepStrictEqual(model.active.script?.steps.map(step => step.status), ['completed', 'failed', 'skipped']);
	});

	for (const outcome of ['unknown', 'completed', 'failed'] as const) {
		test(`cancelling a script preserves a concurrent ${outcome} outcome and stops the queue`, async () => {
			editorService.setActive(input('q_batch'));
			const model = createModel();
			const record = execution('q_batch', 'rq');
			record.executionId = 'ex_1';
			record.state = 'running';
			executionService.start = () => record;
			const run = model.runScript('q_batch', 'SELECT 1; SELECT 2', true);
			await flush();
			await model.cancelActive();
			record.state = outcome;
			executionService.fire(record);
			await run;
			assert.deepStrictEqual(model.active.script?.steps.map(step => step.status), [outcome, 'skipped']);
			assert.deepStrictEqual(executionService.statements, ['SELECT 1;']);
			if (outcome === 'completed') {
				// The cancel reply may precede query.getState, which supplies the result ID.
				record.resultIds.push('rs_1');
				executionService.fire(record);
				assert.strictEqual(executionService.leases[0].isDisposed, true);
				assert.strictEqual(executionService.pages.length, 0);
			}
		});
	}

	test('cancelling a result preview preserves completion and closing a script clears its active connection', async () => {
		editorService.setActive(input('q_batch'));
		const model = createModel();
		executionService.start = () => execution('q_batch', 'rq', ['rs_1']);
		const run = model.runScript('q_batch', 'SELECT 1; SELECT 2', true);
		await flush();
		await model.cancelActive();
		assert.strictEqual(executionService.leases[0].isDisposed, true);
		await executionService.pages[0].error(new Error('Disposed'));
		await run;
		assert.deepStrictEqual(model.active.script?.steps.map(step => step.status), ['completed', 'skipped']);
		assert.ok(model.active.message);
		contextService.onDidReleaseEmitter.fire('q_batch');
		assert.strictEqual(model.active.queryId, undefined);
		assert.strictEqual(model.active.connectionName, undefined);
		assert.strictEqual(model.get('q_batch'), undefined);
	});

	test('a preview read failure does not overwrite a confirmed execution outcome or advance the queue', async () => {
		editorService.setActive(input('q_batch'));
		const model = createModel();
		executionService.start = () => execution('q_batch', 'rq', ['rs_1']);
		const run = model.runScript('q_batch', 'SELECT 1; SELECT 2', true);
		await flush();
		await executionService.pages[0].error(new Error('private details'));
		await run;
		assert.deepStrictEqual(model.active.script?.steps.map(step => step.status), ['completed', 'skipped']);
		assert.strictEqual(executionService.leases[0].isDisposed, true);
		assert.ok(model.active.message && !model.active.message.includes('private details'));
	});

	test('follows the active query and fetches its first page once', async () => {
		const query = input('q_1', 'fixture-a.sqlite');
		editorService.setActive(query);
		const activeModel = createModel();
		assert.strictEqual(activeModel.active.queryId, 'q_1');
		executionService.fire(execution('q_1', 'rq_1', ['rs_1']));
		await flush();
		assert.strictEqual(executionService.leases.length, 1);
		assert.strictEqual(executionService.pages.length, 1);
		assert.strictEqual(activeModel.active.phase, 'loading');

		executionService.pages[0].complete(page('1'));
		await flush();
		assert.deepStrictEqual({
			phase: activeModel.active.phase,
			columns: activeModel.active.columns.map(column => column.name),
			rows: activeModel.active.rows.map(row => row[0]),
		}, {
			phase: 'ready',
			columns: ['n'],
			rows: [{ type: 'int64', text: '1' }],
		});

		// A second focus of the same query is the same model, not a second lease or fetch.
		editorService.setActive(input('q_1', 'fixture-a.sqlite'));
		await flush();
		assert.deepStrictEqual({ leases: executionService.leases.length, pages: executionService.pages.length }, { leases: 1, pages: 1 });
	});

	test('an exportable final page keeps its lease until replacement without offering Stop Reading', async () => {
		editorService.setActive(input('q_1'));
		const model = createModel();
		const record = execution('q_1', 'rq_1', ['rs_1']);
		executionService.fire({ ...record, snapshot: { ...record.snapshot, exportable: true } });
		executionService.pages[0].complete(page('1'));
		await flush();
		assert.strictEqual(model.active.exportExecutionId, record.executionId);
		assert.strictEqual(model.active.canCancel, false);
		assert.strictEqual(executionService.leases[0].isDisposed, false);
		const plan = execution('q_1', 'rq_2', ['rs_2']);
		executionService.fire({ ...plan, snapshot: { ...plan.snapshot, mode: 'explain' } });
		executionService.pages[1].complete(page('2'));
		await flush();
		assert.strictEqual(executionService.leases[0].isDisposed, true);
		assert.strictEqual(executionService.leases[1].isDisposed, true);
		assert.strictEqual(model.active.isExplain, true);
		assert.strictEqual(model.active.exportExecutionId, undefined);
	});

	test('a rebind retires the export lease without losing the displayed rows', async () => {
		editorService.setActive(input('q_1'));
		const model = createModel();
		const record = execution('q_1', 'rq_1', ['rs_1']);
		executionService.fire({ ...record, snapshot: { ...record.snapshot, exportable: true } });
		executionService.pages[0].complete(page('1'));
		await flush();
		executionService.available = false;
		contextService.bindingChange.fire();
		assert.strictEqual(model.active.exportExecutionId, undefined);
		assert.strictEqual(executionService.leases[0].isDisposed, true);
		assert.strictEqual(model.active.rows.length, 1);
	});

	test('a rerun releases the old lease and rejects its late page', async () => {
		editorService.setActive(input('q_1'));
		const model = createModel();

		executionService.fire({ ...execution('q_1', 'rq_1', ['rs_1']), elapsedMs: 12 });
		await flush();
		assert.strictEqual(model.active.elapsedMs, 12);
		const first = executionService.leases[0];
		executionService.fire(execution('q_1', 'rq_2', ['rs_2']));
		await flush();
		assert.strictEqual(model.active.elapsedMs, undefined);
		assert.strictEqual(first.isDisposed, true);
		assert.strictEqual(executionService.leases.length, 2);

		executionService.pages[0].complete(page('old'));
		await flush();
		assert.strictEqual(model.active.phase, 'loading');
		executionService.pages[1].complete(page('new'));
		await flush();
		assert.deepStrictEqual(model.active.rows, [[{ type: 'int64', text: 'new' }]]);
	});

	test('releasing a query disposes its lease and clears the source', async () => {
		editorService.setActive(input('q_1'));
		const model = createModel();
		executionService.fire(execution('q_1', 'rq_1', ['rs_1']));
		await flush();
		const lease = executionService.leases[0];
		executionService.pages[0].complete(page('1'));
		await flush();

		contextService.onDidReleaseEmitter.fire('q_1');
		assert.strictEqual(lease.isDisposed, true);
		assert.deepStrictEqual({ phase: model.active.phase, queryId: model.active.queryId }, { phase: 'empty', queryId: undefined });
	});

	test('a runtime generation change invalidates the old page', async () => {
		editorService.setActive(input('q_1'));
		const model = createModel();
		executionService.fire(execution('q_1', 'rq_1', ['rs_1']));
		await flush();
		const lease = executionService.leases[0];
		executionService.pages[0].complete(page('1'));
		await flush();

		connectionService.onDidChangeRuntimeEmitter.fire({ generation: 2, status: 'ready' });
		assert.strictEqual(lease.isDisposed, true);
		assert.strictEqual(model.active.phase, 'unavailable');
	});
	test('a late view reads the latest run and advances only once per opaque cursor', async () => {
		editorService.setActive(input('q_1'));
		const record = execution('q_1', 'rq_1', ['rs_1']);
		executionService.fire(record);
		const model = createModel();
		await executionService.pages[0].complete({ ...page('1'), nextCursor: 'opaque', hasMore: true });
		await flush();
		model.nextPage();
		model.nextPage();
		assert.deepStrictEqual(executionService.cursors, [null, 'opaque']);
		await executionService.pages[1].complete(page('2'));
		await flush();
		model.nextPage();
		assert.strictEqual(model.active.rowOffset, 0);
		assert.deepStrictEqual(model.active.rows, [...page('1').rows, ...page('2').rows]);
		assert.ok(executionService.leases[0].isDisposed);
		assert.strictEqual(executionService.pages.length, 2);
	});

	test('wide pages share repeated scalars without merging types or modifying the source', async () => {
		editorService.setActive(input('q_1'));
		const model = createModel();
		executionService.fire(execution('q_1', 'rq_1', ['rs_1']));
		const rows = Array.from({ length: 256 }, () => [
			{ type: 'int64', text: '1' }, { type: 'string', value: '1' }, { type: 'decimal', text: '1' }, { type: 'null' }
		] as const);
		await executionService.pages[0].complete({ ...page('1'), rows });
		await flush();
		const cached = model.active.rows;
		assert.deepStrictEqual(cached, rows);
		assert.notStrictEqual(rows[0][0], rows[255][0]);
		assert.strictEqual(cached[0][0], cached[255][0]);
		assert.strictEqual(cached[0][3], cached[255][3]);
	});

	test('the read window discards old rows by row count while keeping absolute positions', async () => {
		editorService.setActive(input('q_1'));
		const model = createModel();
		executionService.fire(execution('q_1', 'rq_1', ['rs_1']));
		for (let batch = 0; batch < 10; batch++) {
			const rows = Array.from({ length: 500 }, (_, index) => page(String(batch * 500 + index)).rows[0]);
			await executionService.pages[batch].complete({ ...page('0'), rows, hasMore: true, nextCursor: String(batch) });
			await flush();
			assert.strictEqual(model.active.rows.length + model.active.rowOffset, (batch + 1) * 500);
			assert.ok(model.active.rows.length <= 4000);
			model.nextPage();
		}
		assert.strictEqual(model.active.rowOffset, 1000);
		assert.deepStrictEqual(model.active.rows[0], page('1000').rows[0]);
		await model.cancelActive();
		await executionService.pages[10].complete(page('late'));
		await flush();
		assert.ok(executionService.leases[0].isDisposed);
		assert.deepStrictEqual(model.active.rows.at(-1), page('4999').rows[0]);
		assert.strictEqual(model.active.phase, 'stopped');
		assert.ok(!model.active.hasMore);
		assert.strictEqual(executionService.cancellations.length, 0);
	});

	test('byte eviction and a failed continuation preserve the last readable rows', async () => {
		editorService.setActive(input('q_1'));
		const model = createModel();
		executionService.fire(execution('q_1', 'rq_1', ['rs_1']));
		const text = 'a'.repeat(512 * 1024);
		for (let batch = 0; batch < 20; batch++) {
			await executionService.pages[batch].complete({ ...page('0'), rows: [[{ type: 'string', value: text }]], hasMore: true, nextCursor: String(batch) });
			await flush();
			model.nextPage();
		}
		await executionService.pages[20].error(new Error('Result expired'));
		await flush();
		assert.ok(model.active.rowOffset > 0);
		assert.strictEqual(model.active.rows.length + model.active.rowOffset, 20);
		assert.ok(model.active.rows.length > 0);
		assert.strictEqual(model.active.message, 'Result expired');
		assert.ok(!model.active.hasMore);
		assert.ok(executionService.leases[0].isDisposed);
	});

	test('a non-advancing page ends the read instead of creating a fetch loop', async () => {
		editorService.setActive(input('q_1'));
		const model = createModel();
		executionService.fire(execution('q_1', 'rq_1', ['rs_1']));
		await executionService.pages[0].complete({ ...page('1'), hasMore: true, nextCursor: 'opaque' });
		await flush();
		model.nextPage();
		await executionService.pages[1].complete({ ...page('2'), hasMore: true, nextCursor: 'opaque' });
		await flush();
		model.nextPage();
		assert.strictEqual(executionService.pages.length, 2);
		assert.deepStrictEqual(model.active.rows, page('1').rows);
		assert.ok(model.active.message);
	});

	test('changing result sets disposes the previous lease and resets the cursor', async () => {
		editorService.setActive(input('q_1'));
		const model = createModel();
		const first = execution('q_1', 'rq_1', ['rs_1', 'rs_2']);
		executionService.fire(first);
		await executionService.pages[0].complete(page('1'));
		await flush();
		model.nextResult();
		assert.strictEqual(executionService.leases[0].isDisposed, true);
		assert.deepStrictEqual(executionService.cursors, [null, null]);
		await executionService.pages[1].complete(page('2'));
		await flush();
		model.nextResult();
		assert.strictEqual(model.active.resultIndex, 2);
		assert.deepStrictEqual(model.active.rows, page('2').rows);
	});

	test('cancellation targets the active execution and waits for its terminal notification', async () => {
		editorService.setActive(input('q_1'));
		const model = createModel();
		const record: INyalaExecutionRecord = { ...execution('q_1', 'rq_1'), executionId: 'ex_1', state: 'running' };
		executionService.fire(record);
		editorService.setActive(input('q_2'));
		await model.cancelActive();
		assert.strictEqual(executionService.cancellations.length, 0);
		editorService.setActive(input('q_1'));
		await model.cancelActive();
		await model.cancelActive();
		assert.deepStrictEqual(executionService.cancellations, ['ex_1']);
		assert.strictEqual(model.active.phase, 'cancelling');
		executionService.fire({ ...record, state: 'cancelled' });
		assert.strictEqual(model.active.phase, 'cancelled');
	});

});
