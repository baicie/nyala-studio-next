/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { upcastPartial } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { NyalaObjectData } from '../../connections/browser/nyalaObjectData.js';
import { NyalaObjectEdits } from '../../connections/browser/nyalaObjectEdits.js';
import { INyalaGridServices } from '../../query/browser/nyalaResultsGrid.js';
import { INyalaQueryContextService, NyalaQueryContext } from '../../query/common/nyalaQueryContext.js';
import { INyalaExecutionRecord } from '../../query/common/nyalaQueryExecution.js';
import { INyalaQueryExecutionService, INyalaResultLease, INyalaResultPage } from '../../query/common/nyalaQueryExecutionService.js';

suite('Nyala table data pages', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createPage() {
		const root = append(mainWindow.document.body, $('.nyala-object'));
		root.style.cssText = 'width: 800px; height: 360px; position: absolute; top: 0;';
		store.add(toDisposable(() => root.remove()));
		const handle = { profileId: 'local', sessionId: 's_a', sessionGeneration: 1, runtimeGeneration: 2 };
		const columns = [{ ordinal: 0, name: 'id', nativeType: 'INTEGER', primaryKey: true, nullable: false }];
		const page = (id: number, hasMore = false): INyalaResultPage => ({
			columns, rows: [[{ type: 'int64', text: String(id) }]], hasMore, nextCursor: hasMore ? 'next' : null,
		});
		let read = async () => page(1);
		let released = 0;
		let disposed = 0;
		const queries: { sql: string; values?: string[] }[] = [];
		const contexts = upcastPartial<INyalaQueryContextService>({
			create: id => store.add(new NyalaQueryContext(id!)),
			bind: async context => {
				const binding = { ...handle, profileName: 'local' };
				context.bind(binding, { readOnly: true });
				return { ok: true, binding };
			},
			release: () => released++,
		});
		const executions = upcastPartial<INyalaQueryExecutionService>({
			execute: async (_id, sql, _mode, options) => {
				queries.push({ sql, values: options?.bindings?.map(item => item.value) });
				return { ok: true, record: upcastPartial<INyalaExecutionRecord>({ state: 'completed', executionId: 'ex_a', resultIds: ['rs_a'] }) };
			},
			acquireResult: () => upcastPartial<INyalaResultLease>({ resultId: 'rs_a', dispose: () => disposed++ }),
			fetchPage: () => read(),
		});
		store.add(new NyalaObjectData(
			root, { handle, kind: 'table', name: 'titles' }, { columns }, { tables: ['titles'], views: [], indexes: [] },
			upcastPartial<IInstantiationService>({}), contexts, executions, upcastPartial<IClipboardService>({}),
			upcastPartial<INyalaGridServices>({}), upcastPartial<NyalaObjectEdits>({}),
		));
		const element = (name: string) => root.querySelector<HTMLElement>('.nyala-' + name)!;
		const button = (label: string) => [...root.querySelectorAll<HTMLElement>('.monaco-button')].find(item => item.textContent === label)!;
		const change = (field: string, value: string) => {
			const node = [...root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[name=' + field + ']')].at(-1)!;
			node.value = value;
			node.dispatchEvent(new mainWindow.Event(field === 'value' ? 'input' : 'change', { bubbles: true }));
		};
		const state = () => [
			element('results-cell').textContent, element('object-filter-clear').hidden,
			...[button('Previous'), element('object-edit'), element('object-import')].map(item => item.getAttribute('aria-disabled')),
		];
		return {
			button, element, state, queries, page, change,
			setRead(reader: () => Promise<INyalaResultPage>) { read = reader; },
			released: () => [released, disposed]
		};
	}

	test('manual counts and direct navigation keep reads bounded and reject stale replacements', async () => {
		const { button, element, queries, page, setRead, released } = createPage();
		setRead(async () => page(1, true));
		await timeout(0);
		const total = element('object-total');
		const status = element('object-page');
		const size = element('object-size') as HTMLSelectElement;
		const row = element('object-row') as HTMLInputElement;
		assert.strictEqual(total.textContent, 'Rows not counted');
		assert.strictEqual(queries.length, 1);
		assert.strictEqual(element('object-last').getAttribute('aria-disabled'), 'true');
		setRead(async () => page(208));
		element('object-count').click();
		await timeout(0);
		assert.strictEqual(total.textContent, 'Total rows: 208');
		assert.strictEqual(element('results-cell').textContent, '1');
		assert.strictEqual(queries.length, 2);

		setRead(async () => page(1, true));
		size.value = '25';
		size.dispatchEvent(new mainWindow.Event('change'));
		await timeout(0);
		assert.ok(queries.at(-1)?.sql.endsWith('LIMIT 26 OFFSET 0'));
		for (const value of ['0', '-1', '2e1', '1.5', '209', '9007199254740993']) {
			row.value = value;
			element('object-go').click();
			assert.strictEqual(status.textContent, 'Invalid row number.');
		}
		assert.strictEqual(queries.length, 3);
		row.value = '135';
		setRead(async () => page(135, true));
		row.dispatchEvent(new mainWindow.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
		await timeout(0);
		assert.strictEqual(queries.length, 4);
		assert.ok(queries.at(-1)?.sql.endsWith('LIMIT 26 OFFSET 134'));
		assert.strictEqual(total.textContent, 'Total rows: 208');
		setRead(async () => page(201, true));
		element('object-last').click();
		await timeout(0);
		assert.ok(queries.at(-1)?.sql.endsWith('LIMIT 26 OFFSET 200'));
		assert.strictEqual(element('results-cell').textContent, '201');
		setRead(async () => page(202, true));
		button('Next').click();
		await timeout(0);
		assert.ok(queries.at(-1)?.sql.endsWith('LIMIT 26 OFFSET 201'));
		setRead(async () => page(201, true));
		button('Previous').click();
		await timeout(0);
		assert.ok(queries.at(-1)?.sql.endsWith('LIMIT 26 OFFSET 200'));

		setRead(async () => { throw new Error('Unavailable'); });
		size.value = '50';
		size.dispatchEvent(new mainWindow.Event('change'));
		await timeout(0);
		assert.strictEqual(size.value, '25');
		assert.strictEqual(element('results-cell').textContent, '201');
		assert.strictEqual(status.textContent, 'Unavailable');
		setRead(async () => ({ ...page(0), rows: [] }));
		element('object-last').click();
		await timeout(0);
		assert.strictEqual(total.textContent, 'Rows not counted');
		assert.strictEqual(element('results-cell').textContent, '201');
		assert.strictEqual(element('object-last').getAttribute('aria-disabled'), 'true');
		setRead(async () => page(1, false));
		element('object-first').click();
		await timeout(0);
		assert.strictEqual(element('results-cell').textContent, '1');
		assert.deepStrictEqual(released(), [queries.length, queries.length]);
	});

	test('a count after another writer deletes the last batch locks stale rows until reload', async () => {
		const { button, element, page, setRead } = createPage();
		await timeout(0);
		const row = element('object-row') as HTMLInputElement;
		row.value = '101';
		setRead(async () => page(101));
		element('object-go').click();
		await timeout(0);
		setRead(async () => page(100));
		element('object-count').click();
		await timeout(0);
		assert.strictEqual(element('object-total').textContent, 'Total rows: 100');
		assert.match(element('object-page').textContent!, /Reload/);
		assert.strictEqual(element('object-edit').getAttribute('aria-disabled'), 'true');
		assert.strictEqual(element('object-import').getAttribute('aria-disabled'), 'true');
		assert.strictEqual(button('Next').getAttribute('aria-disabled'), 'true');
		setRead(async () => ({ ...page(0), rows: [] }));
		button('Reload Page').click();
		await timeout(0);
		assert.strictEqual(element('object-page').textContent, 'No rows');
		assert.ok(!element('results-cell'));
		assert.strictEqual(element('object-total').textContent, 'Rows not counted');
		setRead(async () => page(1));
		element('object-first').click();
		await timeout(0);
		assert.strictEqual(element('results-cell').textContent, '1');
		assert.strictEqual(element('object-edit').getAttribute('aria-disabled'), 'false');
	});

	test('a recount after an append enables the next read and blocks changes to stale rows', async () => {
		const { button, element, page, setRead, queries } = createPage();
		await timeout(0);
		setRead(async () => page(2));
		element('object-count').click();
		await timeout(0);
		assert.strictEqual(element('object-total').textContent, 'Total rows: 2');
		assert.strictEqual(button('Next').getAttribute('aria-disabled'), 'false');
		assert.strictEqual(element('object-edit').getAttribute('aria-disabled'), 'true');
		button('Next').click();
		await timeout(0);
		assert.ok(queries.at(-1)?.sql.endsWith('OFFSET 1'));
		assert.strictEqual(element('results-cell').textContent, '2');
		assert.strictEqual(element('object-edit').getAttribute('aria-disabled'), 'false');
	});

	test('a cancelled recount, a failed count and a late reply cannot publish totals or change rows', async () => {
		const { button, element, queries, page, setRead, released } = createPage();
		await timeout(0);
		const delayed = new DeferredPromise<INyalaResultPage>();
		setRead(() => delayed.p);
		element('object-count').click();
		await timeout(0);
		assert.strictEqual(element('object-edit').getAttribute('aria-disabled'), 'true');
		button('Stop').click();
		await timeout(0);
		setRead(async () => page(1));
		element('object-count').click();
		await timeout(0);
		await delayed.complete(page(8));
		await timeout(0);
		assert.strictEqual(element('object-total').textContent, 'Total rows: 1');
		setRead(async () => { throw new Error('Offline'); });
		element('object-count').click();
		await timeout(0);
		assert.strictEqual(element('object-total').textContent, 'Rows not counted');
		assert.strictEqual(element('object-page').textContent, 'Offline');
		assert.strictEqual(element('results-cell').textContent, '1');
		assert.deepStrictEqual(released(), [queries.length, queries.length]);
	});

	test('a cancelled clear and a failed replacement preserve the filtered page, order and write isolation', async () => {
		const { button, element, change, state, queries, page, setRead, released } = createPage();
		await timeout(0);
		const original = ['1', true, 'true', 'false', 'false'];
		assert.deepStrictEqual(state(), original);
		element('object-filter').click();
		for (const [operator, value] of [['ge', '3'], ['le', '4']]) {
			element('filter-add-condition').click();
			change('operator', operator);
			change('value', value);
		}
		element('filter-add-sort').click();
		change('direction', 'desc');
		setRead(async () => page(4, true));
		element('filter-apply').click();
		await timeout(0);
		setRead(async () => page(3));
		button('Next').click();
		await timeout(0);
		const filtered = ['3', false, 'false', 'true', 'true'];
		assert.deepStrictEqual(state(), filtered);
		const second = queries.at(-1)!;
		assert.ok(second.sql.includes(' DESC LIMIT 101 OFFSET 1'));
		assert.deepStrictEqual(second.values, ['3', '4']);

		const delayed = new DeferredPromise<INyalaResultPage>();
		setRead(() => delayed.p);
		element('object-filter-clear').click();
		await timeout(0);
		button('Stop').click();
		await timeout(0);
		await delayed.complete(page(1));
		assert.deepStrictEqual(state(), filtered);
		assert.strictEqual(element('object-page').textContent, 'Preview stopped');

		element('object-filter').click();
		change('value', '8');
		setRead(async () => { throw new Error('Offline'); });
		element('filter-apply').click();
		await timeout(0);
		assert.deepStrictEqual(state(), filtered);
		assert.strictEqual(element('object-page').textContent, 'Offline');
		assert.deepStrictEqual(queries.at(-1)?.values, ['3', '8']);
		setRead(async () => page(3));
		button('Reload Page').click();
		await timeout(0);
		assert.deepStrictEqual(queries.at(-1), second);
		assert.deepStrictEqual(state(), filtered);

		setRead(async () => page(1));
		element('object-filter-clear').click();
		await timeout(0);
		assert.deepStrictEqual(state(), original);
		assert.deepStrictEqual(queries.at(-1), queries[0]);
		assert.deepStrictEqual(released(), [7, 7]);
	});
});
