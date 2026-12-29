/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Event } from '../../../../../base/common/event.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IFileDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { FileSystemProviderCapabilities, IFileService } from '../../../../../platform/files/common/files.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IProgressService } from '../../../../../platform/progress/common/progress.js';
import { IQuickInputService, IQuickPickItem } from '../../../../../platform/quickinput/common/quickInput.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { NyalaTableExport } from '../../connections/browser/nyalaTableExport.js';
import type { INyalaFilterScope } from '../../connections/common/nyalaTableFilter.js';
import { INyalaQueryContextService, NyalaQueryContext } from '../../query/common/nyalaQueryContext.js';
import { INyalaQueryExecutionService, INyalaResultPage, INyalaRunOptions } from '../../query/common/nyalaQueryExecutionService.js';
import { NyalaExportFormat } from '../../query/common/nyalaResultExport.js';
import { NyalaSqlDialect } from '../../query/common/nyalaSqlStatements.js';

suite('Nyala complete table export', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const handle = { profileId: 'local', sessionId: 's_a', sessionGeneration: 1, runtimeGeneration: 2 };
	const location = { handle, name: 'order', kind: 'table' as const };
	const columns = [{ ordinal: 0, name: 'id', nativeType: 'INTEGER' }, { ordinal: 1, name: 'note', nativeType: 'TEXT' }];
	const scope: INyalaFilterScope = {
		metadata: { columns: [{ ...columns[0], primaryKey: true, nullable: false }, { ...columns[1], nullable: true }] },
		filter: { match: 'all', conditions: [{ column: 1, operator: 'eq', value: 'O\'Neil' }], order: [{ column: 0, direction: 'desc' }] },
	};
	const first: INyalaResultPage = {
		columns, rows: [[{ type: 'int64', text: '9223372036854775807' }, { type: 'string', value: 'a,"b"\nc' }]],
		nextCursor: 'next', hasMore: true,
	};
	const last: INyalaResultPage = {
		columns, rows: [[{ type: 'int64', text: '2' }, { type: 'string', value: '' }], [{ type: 'int64', text: '3' }, { type: 'null' }]],
		rowCountEstimate: 3, nextCursor: null, hasMore: false,
	};

	function setup(format: NyalaExportFormat, driver: NyalaSqlDialect = 'sqlite') {
		const cancel = store.add(new CancellationTokenSource());
		const log: string[] = [];
		const picks: string[][] = [];
		const runs: INyalaRunOptions[] = [];
		const state = {
			sessionId: handle.sessionId, readOnly: true, exists: false, decline: false, failed: false, data: '',
			scopeIndex: 0, cancelAt: 0,
			read: (cursor: string | null): INyalaResultPage => cursor ? last : first,
		};
		const context = store.add(new NyalaQueryContext('preview'));
		const contexts = {
			runtimeState: { status: 'ready', generation: 2, supportsResultExport: true },
			create: () => context,
			bind: async () => {
				context.bind({ ...handle, profileName: 'demo', driver, sessionId: state.sessionId }, { readOnly: state.readOnly });
				return { ok: true, binding: context.binding };
			},
			release: () => log.push('release context')
		} as unknown as INyalaQueryContextService;
		const executions = {
			execute: async (_id: string, sql: string, _mode: string, options: INyalaRunOptions = {}) => {
				runs.push(options);
				log.push(sql);
				return {
					ok: true, record: state.failed
						? { state: 'failed', error: { data: { kind: 'RESOURCE_LIMIT' } } }
						: { state: 'completed', executionId: 'ex_a', resultIds: ['rs_a'] }
				};
			},
			acquireResult: () => ({ resultId: 'rs_a', dispose: () => log.push('release lease') }),
			canExport: () => true,
			fetchPage: async (_lease: unknown, cursor: string | null) => state.read(cursor),
			exportChunk: async (_lease: unknown, requested: string) => {
				assert.strictEqual(requested, format);
				return { text: 'all', rowCount: 800, hasMore: false, nextCursor: null };
			},
		} as unknown as INyalaQueryExecutionService;
		const quick = {
			pick: async (items: IQuickPickItem[]) => {
				picks.push(items.map(item => item.label));
				if (state.cancelAt === picks.length) {
					cancel.cancel();
				}
				return state.decline ? undefined : items.find(item => item.label === format.toUpperCase()) ?? items[state.scopeIndex];
			},
		} as unknown as IQuickInputService;
		const dialogs = {
			defaultFilePath: async () => URI.file('/test'),
			showSaveDialog: async () => URI.file('/test/data.' + format),
		} as unknown as IFileDialogService;
		const files = {
			exists: async () => state.exists,
			getProvider: () => ({
				capabilities: FileSystemProviderCapabilities.FileOpenReadWriteClose,
				open: async () => 1,
				write: async (_fd: number, _pos: number, bytes: Uint8Array) => {
					state.data += new TextDecoder().decode(bytes);
					return bytes.length;
				},
				close: async () => log.push('close'),
			}),
			del: async () => log.push('discard'),
			move: async () => log.push('publish')
		} as unknown as IFileService;
		const progress = { withProgress: (_opts: unknown, task: () => Promise<number>) => task() } as unknown as IProgressService;
		const notifications = {
			info: () => log.push('ok'), warn: () => log.push('warn'), error: () => log.push('failed')
		} as unknown as INotificationService;
		const lifecycle = { onWillShutdown: Event.None } as unknown as ILifecycleService;
		const exporter = store.add(new NyalaTableExport(contexts, executions, quick, dialogs, files, progress, notifications, lifecycle));
		return { state, log, context, cancel, exporter, runs, picks };
	}

	test('exports all matches in the applied order with bound values and no page limit on each driver', async () => {
		for (const driver of ['sqlite', 'postgresql', 'mysql'] as const) {
			const { exporter, picks, runs, log } = setup('json', driver);
			await exporter.save(driver === 'sqlite' ? location : { ...location, schema: 'sales' }, CancellationToken.None, scope);
			assert.deepStrictEqual(picks, [['All Matching Rows', 'Entire Table'], ['CSV', 'JSON']]);
			assert.strictEqual(runs.length, 1);
			assert.deepStrictEqual(runs[0].bindings, [{ type: 'text', value: 'O\'Neil' }]);
			assert.ok(log[0].includes(' WHERE ') && log[0].includes(' ORDER BY ') && log[0].includes(' DESC'));
			assert.ok(!/LIMIT|OFFSET|Neil/.test(log[0]));
			assert.ok(log[0].includes(driver === 'postgresql' ? '$1' : '?'));
			assert.deepStrictEqual(log.slice(1), ['close', 'publish', 'release lease', 'release context', 'ok']);
		}
	});

	test('only an explicit whole-table choice drops the filter and sort, and unfiltered export skips the scope picker', async () => {
		for (const active of [scope, undefined]) {
			const { exporter, picks, runs, log, state } = setup('csv');
			state.scopeIndex = 1;
			await exporter.save(location, CancellationToken.None, active);
			assert.strictEqual(picks.length, active ? 2 : 1);
			assert.strictEqual(log[0], 'SELECT * FROM "order"');
			assert.strictEqual(runs[0].bindings, undefined);
			assert.ok(log.includes('publish'));
		}
	});

	test('a sort by itself can export all rows in the current order', async () => {
		const { exporter, picks, log } = setup('csv');
		await exporter.save(location, CancellationToken.None, { ...scope, filter: { ...scope.filter, conditions: [] } });
		assert.deepStrictEqual(picks[0], ['All Rows in Current Order', 'Entire Table']);
		assert.ok(log[0].includes(' ORDER BY ') && !/WHERE|LIMIT|OFFSET/.test(log[0]));
		assert.ok(log.includes('publish'));
	});

	test('dismissing or cancelling either picker cannot fall back to an unrestricted export', async () => {
		for (const change of [{ decline: true }, { cancelAt: 1 }, { cancelAt: 2 }]) {
			const { exporter, state, picks, cancel, log } = setup('csv');
			Object.assign(state, change);
			await exporter.save(location, cancel.token, scope);
			assert.strictEqual(picks.length, change.cancelAt ?? 1);
			assert.deepStrictEqual(log, []);
		}
	});

	test('rejects invalid matching columns instead of falling back to the whole table', async () => {
		const { exporter, log } = setup('json');
		await exporter.save(location, CancellationToken.None, { ...scope, metadata: { columns: scope.metadata.columns.slice(0, 1) } });
		assert.deepStrictEqual(log, ['release context', 'failed']);
	});

	test('SQLite consumes every page and preserves int64, NULL and empty text in CSV and typed JSON', async () => {
		for (const format of ['csv', 'json'] as const) {
			const { state, log, exporter } = setup(format);
			await exporter.save(location, CancellationToken.None);
			assert.deepStrictEqual(log, ['SELECT * FROM "order"', 'close', 'publish', 'release lease', 'release context', 'ok']);
			if (format === 'json') {
				assert.deepStrictEqual(JSON.parse(state.data), { columns, rows: [...first.rows, ...last.rows] });
			} else {
				assert.strictEqual(state.data, '"id","note"\r\n9223372036854775807,"a,""b""\nc"\r\n2,""\r\n3,\r\n');
			}
		}
	});

	test('empty SQLite tables have a CSV header or typed columns and an empty JSON array', async () => {
		for (const format of ['csv', 'json'] as const) {
			const { state, log, exporter } = setup(format);
			state.read = () => ({ ...last, rows: [], rowCountEstimate: 0 });
			await exporter.save(location, CancellationToken.None);
			assert.ok(log.includes('publish'));
			assert.strictEqual(state.data, format === 'csv' ? '"id","note"\r\n' : JSON.stringify({ columns, rows: [] }));
		}
	});

	test('protects spreadsheet formula prefixes in both SQLite column names and values', async () => {
		const { state, exporter } = setup('csv');
		state.read = () => ({
			columns: [{ ...columns[0], name: '@name' }], rows: [[{ type: 'string', value: '  \uff1dcalc' }]],
			hasMore: false, nextCursor: null, rowCountEstimate: 1,
		});
		await exporter.save(location, CancellationToken.None);
		assert.strictEqual(state.data, '"\'@name"\r\n"\'  \uff1dcalc"\r\n');
	});

	test('network tables are quoted separately and use the Rust export stream without a page limit', async () => {
		for (const driver of ['postgresql', 'mysql'] as const) {
			const { state, log, exporter } = setup('json', driver);
			await exporter.save({ ...location, schema: 'a.b', name: 'n"\u0060x' }, CancellationToken.None);
			assert.strictEqual(log[0], driver === 'postgresql' ? 'SELECT * FROM "a.b"."n""\u0060x"' : 'SELECT * FROM \u0060a.b\u0060.\u0060n"\u0060\u0060x\u0060');
			assert.strictEqual(state.data, 'all');
			assert.ok(log.includes('publish'));
		}
	});

	test('decline, existing file, stale handle or writable binding never execute a query', async () => {
		for (const change of [{ decline: true }, { exists: true }, { sessionId: 's_new' }, { readOnly: false }]) {
			const { state, log, exporter } = setup('csv');
			Object.assign(state, change);
			await exporter.save(location, CancellationToken.None);
			assert.ok(!log.some(item => item.startsWith('SELECT') || item === 'publish'));
		}
	});

	test('row limits on network queries fail before opening the destination', async () => {
		for (const driver of ['postgresql', 'mysql'] as const) {
			const { state, log, exporter } = setup('csv', driver);
			state.failed = true;
			await exporter.save({ ...location, schema: 'app' }, CancellationToken.None);
			assert.deepStrictEqual(log.slice(1), ['release context', 'failed']);
		}
	});

	test('cancel, stale binding, oversize row or inconsistent terminal count discard the SQLite prefix', async () => {
		for (const scenario of ['cancel', 'unbind', 'oversize', 'count', 'missing', 'partial row']) {
			const { state, log, exporter, cancel, context } = setup('json');
			state.read = cursor => {
				if (!cursor) {
					return first;
				}
				switch (scenario) {
					case 'cancel': cancel.cancel(); break;
					case 'unbind': context.unbind('connection-closed'); break;
					case 'oversize': throw new Error('RESOURCE_LIMIT');
					case 'count': return { ...last, rowCountEstimate: 4 };
					case 'missing': return { ...last, rowCountEstimate: undefined };
					case 'partial row': return { ...last, rows: [[], []] };
				}
				return last;
			};
			await exporter.save(location, cancel.token);
			assert.ok(!log.includes('publish'));
			assert.deepStrictEqual(log.slice(1, 5), ['close', 'discard', 'release lease', 'release context']);
		}
	});
});
