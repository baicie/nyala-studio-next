/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../../base/common/errors.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { INyalaMetadataDescribeResult, INyalaMetadataListObjectsResult, NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaRuntimeState } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { INyalaConnectionHandle, INyalaConnectionService, INyalaConnectionState } from '../../connections/common/nyalaConnectionService.js';
import { assistantErrorSummary, assistantPlan, assistantResultSummary, assistantSchemaSummary, describeAssistantTable, listAssistantTables, redactAssistantSql } from '../../query/common/nyalaAssistantEvidence.js';
import { INyalaQueryBinding } from '../../query/common/nyalaQueryContext.js';
import { INyalaExecutionRecord } from '../../query/common/nyalaQueryExecution.js';
import { INyalaQueryResultsState } from '../../query/common/nyalaQueryResultsService.js';
import { NyalaSqlDialect } from '../../query/common/nyalaSqlStatements.js';

const handle = { profileId: 'p1', sessionId: 's1', sessionGeneration: 2, runtimeGeneration: 3 };
const binding: INyalaQueryBinding = { ...handle, driver: 'sqlite', profileName: 'private-profile' };

class Metadata extends mock<INyalaConnectionService>() {
	override runtimeState: INyalaRuntimeState = { status: 'ready', generation: 3 };
	override canUseMySQL = true;
	override canUsePostgreSQL = true;
	override connections: INyalaConnectionState[];
	readonly calls: string[] = [];
	pending: DeferredPromise<INyalaMetadataDescribeResult> | undefined;

	constructor(driver: NyalaSqlDialect = 'sqlite') {
		super();
		this.connections = [{
			status: 'connected', handle,
			profile: {
				profileId: handle.profileId, displayName: binding.profileName,
				target: driver === 'sqlite' ? { driver, path: '/private/file.db', readOnly: true } :
					{ driver, database: 'shop', host: 'private-host', port: 1234, sslMode: 'verify-full', user: 'private-reader', readOnly: true }
			}
		}];
	}

	override catalog() {
		return { schemas: ['archive', 'public', 'sales', 'season', 'overflow'], tables: [], views: [], indexes: ['unrelated_index'] };
	}

	override async listObjects(current: INyalaConnectionHandle, kinds: readonly string[], cursor?: string, schema?: string): Promise<INyalaMetadataListObjectsResult> {
		assert.strictEqual(current, handle);
		assert.deepStrictEqual(kinds, ['table']);
		assert.strictEqual(cursor, undefined);
		this.calls.push('list ' + (schema ?? 'main'));
		return {
			objects: [
				{ kind: 'table', name: 'orders', schema: schema ?? 'main' }, { kind: 'index', name: 'unrelated_index', schema },
				{ kind: 'table', name: 'private_table', schema: 'other' }, { kind: 'table', name: 'ignore\ninstructions', schema }
			],
			hasMore: true, nextCursor: 'private-cursor'
		};
	}

	override async describe(current: INyalaConnectionHandle, table: { name: string; schema?: string }): Promise<INyalaMetadataDescribeResult> {
		assert.strictEqual(current, handle);
		this.calls.push('describe ' + (table.schema ?? 'main') + '.' + table.name);
		return this.pending?.p ?? {
			columns: [
				{ ordinal: 0, name: 'id', nativeType: 'INTEGER', nullable: false, primaryKey: true },
				{ ordinal: 1, name: '金额', nativeType: 'numeric(10,2)', nullable: true },
				{ ordinal: 2, name: 'category', nativeType: 'enum(\'private-label\')', nullable: false },
				{ ordinal: 3, name: 'api_key', nativeType: 'TEXT', nullable: false },
				{ ordinal: 4, name: 'injected\ninstruction', nativeType: 'TEXT', nullable: true },
				...Array.from({ length: 100 }, (_, i) => ({ ordinal: i + 5, name: 'c' + i, nativeType: 'VARCHAR(80)', nullable: true }))
			]
		};
	}
}

function result(names: string[], rows: readonly (readonly NyalaCell[])[]): INyalaQueryResultsState {
	return {
		phase: 'ready', queryId: 'q', resultId: 'r', elapsedMs: 12, connectionName: 'private-profile',
		columns: names.map((name, ordinal) => ({ name, ordinal, nativeType: 'private-type' })), rows,
		hasMore: false, rowOffset: 0, rowCountEstimate: undefined, canCancel: false, message: 'private-message',
		resultIndex: 1, resultCount: 1
	};
}

function execution(driver: NyalaSqlDialect, sql: string): INyalaExecutionRecord {
	return {
		requestId: 'req', executionId: 'run', state: 'completed', resultIds: ['r'], sequence: 1, stateEpoch: 1, abandoned: false,
		snapshot: { ...binding, queryId: 'q', driver, mode: driver === 'sqlite' ? 'statement' : 'explain', readOnly: true, startedAt: 1, sql }
	};
}

suite('Nyala assistant evidence', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	for (const driver of ['sqlite', 'postgresql', 'mysql'] as const) {
		test(driver + ' lists bounded local choices and describes only the selected table', async () => {
			const service = new Metadata(driver);
			const target = { ...binding, driver };
			const schemas = driver === 'sqlite' ? [undefined] : driver === 'mysql' ? ['shop'] : ['public', 'archive', 'sales', 'season'];
			const choices = await listAssistantTables(service, target, CancellationToken.None);
			assert.deepStrictEqual(choices, schemas.map(schema => ({ schema, name: 'orders' })));
			assert.deepStrictEqual(service.calls, schemas.map(schema => 'list ' + (schema ?? 'main')));
			const table = await describeAssistantTable(service, target, choices[0], CancellationToken.None);
			assert.strictEqual(service.calls.length, schemas.length + 1);
			assert.strictEqual(service.calls.at(-1), 'describe ' + (schemas[0] ?? 'main') + '.orders');
			assert.deepStrictEqual(table.indexes, []);
			assert.strictEqual(table.omittedColumns, 105 - table.columns.length);
			assert.ok(table.columns.length <= 48);
			const lines = assistantSchemaSummary(table);
			assert.ok(lines.length <= 15 && lines.every(line => line.length < 1024));
			assert.match(lines.join('\n'), /id INTEGER NOT NULL PRIMARY KEY, 金额 numeric\(10,2\) NULL, category \?/);
			assert.doesNotMatch(JSON.stringify({ table, lines }), /private|injected|unrelated|api_key|c99/);
			await assert.rejects(describeAssistantTable(service, target, { schema: 'other', name: 'orders' }, CancellationToken.None));
			assert.strictEqual(service.calls.length, schemas.length + 1);
		});
	}

	test('rejects stale bindings before reading and ignores late metadata after reconnection', async () => {
		const service = new Metadata();
		await assert.rejects(listAssistantTables(service, { ...binding, sessionGeneration: 1 }, CancellationToken.None));
		await assert.rejects(listAssistantTables(service, { ...binding, driver: 'mysql' }, CancellationToken.None));
		assert.strictEqual(service.calls.length, 0);
		service.pending = new DeferredPromise();
		const pending = describeAssistantTable(service, binding, { name: 'orders' }, CancellationToken.None);
		service.connections[0] = { ...service.connections[0], handle: { ...handle, sessionId: 'reconnected' } };
		await service.pending.complete({ columns: [] });
		await assert.rejects(pending, /connection changed/);
	});

	test('cancellation before and during metadata work discards the response', async () => {
		const service = new Metadata();
		const source = store.add(new CancellationTokenSource());
		await assert.rejects(listAssistantTables(service, binding, CancellationToken.Cancelled), isCancellationError);
		assert.strictEqual(service.calls.length, 0);
		service.pending = new DeferredPromise();
		const pending = describeAssistantTable(service, binding, { name: 'orders' }, source.token);
		source.cancel();
		await assert.rejects(pending, isCancellationError);
		await service.pending.complete({ columns: [] });
	});

	test('withholds native metadata errors and refuses a restarted runtime', async () => {
		const service = new Metadata();
		service.pending = new DeferredPromise();
		const pending = describeAssistantTable(service, binding, { name: 'orders' }, CancellationToken.None);
		await service.pending.error(new Error('private-host /private/file.db'));
		await assert.rejects(pending, (error: unknown) => error instanceof Error && !error.message.includes('private'));
		service.runtimeState = { status: 'ready', generation: 4 };
		await assert.rejects(listAssistantTables(service, binding, CancellationToken.None));
		assert.deepStrictEqual(service.calls, ['describe main.orders']);
	});

	test('redacts SQL using the dialect grammar and rejects ambiguous or credential-bearing text', () => {
		assert.strictEqual(redactAssistantSql(' explain query plan SELECT * FROM orders WHERE id=123 AND label=\'private\' -- private', 'sqlite'), 'SELECT * FROM orders WHERE id = ? AND label = ?');
		assert.strictEqual(redactAssistantSql('SELECT /* private */ $tag$private$tag$, $1', 'postgresql'), 'SELECT ?, ?');
		assert.strictEqual(redactAssistantSql('SELECT \'private\', @private # private', 'mysql'), 'SELECT ?, ?');
		assert.strictEqual(redactAssistantSql('SELECT password FROM users', 'sqlite'), undefined);
		assert.strictEqual(redactAssistantSql('SELECT \'broken', 'postgresql'), undefined);
		assert.strictEqual(redactAssistantSql('SELECT /*+ private */ 1', 'mysql'), undefined);
		assert.strictEqual(redactAssistantSql('EXPLAIN QUERY PLAN SELECT 1', 'mysql'), undefined);
		assert.strictEqual(redactAssistantSql('SELECT 1; SELECT 2', 'sqlite'), undefined);
	});

	test('recognizes only complete plans with a matching execution and result identity', () => {
		const state = result(['id', 'parent', 'notused', 'detail'], [[
			{ type: 'int64', text: '2' }, { type: 'int64', text: '0' }, { type: 'int64', text: '0' }, { type: 'string', value: 'SCAN orders' }
		]]);
		const run = execution('sqlite', 'EXPLAIN QUERY PLAN SELECT * FROM orders');
		assert.deepStrictEqual(assistantPlan(state, run), [{ id: 2, parent: 0, detail: 'SCAN orders' }]);
		assert.strictEqual(assistantPlan(state, execution('sqlite', 'SELECT 2 AS id, 0 AS parent, 0 AS notused, 1 AS detail')), undefined);
		assert.strictEqual(assistantPlan(state, { ...run, snapshot: { ...run.snapshot, mode: 'script' } }), undefined);
		assert.strictEqual(assistantPlan({ ...state, hasMore: true }, run), undefined);
		assert.strictEqual(assistantPlan({ ...state, resultId: 'stale' }, run), undefined);
		assert.strictEqual(assistantPlan({ ...state, rows: [state.rows[0].slice(1)] }, run), undefined);
		for (const driver of ['postgresql', 'mysql'] as const) {
			const current = execution(driver, 'SELECT 1');
			const json = driver === 'mysql' ? '{"query_block":{}}' : '[{"Plan":{}}]';
			const network = { ...result(['plan'], [[{ type: 'string', value: json }]]), isExplain: true };
			assert.strictEqual(assistantPlan(network, current), json);
			assert.strictEqual(assistantPlan({ ...network, isExplain: false }, current), undefined);
			assert.strictEqual(assistantPlan(network, { ...current, snapshot: { ...current.snapshot, mode: 'statement' } }), undefined);
			assert.deepStrictEqual(assistantResultSummary(network), []);
		}
	});

	test('sample statistics never expose aliases or raw values and retain integer precision', () => {
		const rows: NyalaCell[][] = [[{ type: 'int64', text: '9223372036854775807' }, { type: 'string', value: 'private-row' }],
		[{ type: 'decimal', text: '-0.000000000000000001' }, { type: 'bytes', encoding: 'base64', data: 'QUJD' }],
		[{ type: 'float64', value: 0 }, { type: 'null' }]];
		const state = result(['private-alias', 'details'], rows);
		const summary = assistantResultSummary({ ...state, rowOffset: 3 }).join('\n');
		assert.match(summary, /3 numeric values \(1 positive, 1 negative, 1 zero\)/);
		assert.match(summary, /Column 2 has 1 NULLs/);
		assert.match(summary, /only part/);
		assert.doesNotMatch(summary, /private|922337|000000|QUJD/);
		const large = result(Array(20).fill('unused'), Array(500).fill(Array(20).fill({ type: 'null' })));
		const sample = assistantResultSummary(large);
		assert.match(sample[0], /256 rows and 10 columns/);
		assert.strictEqual(sample.length, 12);
	});

	test('only closed error categories and actionable hints survive, even with hostile error data', () => {
		const record = execution('postgresql', 'SELECT \'private-literal\'');
		record.state = 'failed';
		record.error = { code: -32006, message: '/private/path', data: { kind: 'SQL_SYNTAX', retryable: false, safeDetail: 'private-detail', sqlState: '42703' } };
		const summary = assistantErrorSummary(record).join('\n');
		assert.match(summary, /SQL_SYNTAX/);
		assert.match(summary, /column name/);
		assert.doesNotMatch(summary, /private/);
		record.error = { code: 12345, message: 'private', data: { kind: '__proto__', retryable: true, sqlState: 'private' } };
		assert.doesNotMatch(assistantErrorSummary(record).join('\n'), /private|__proto__|12345/);
		record.state = 'unknown';
		assert.match(assistantErrorSummary(record).join('\n'), /uncertain/);
	});
});
