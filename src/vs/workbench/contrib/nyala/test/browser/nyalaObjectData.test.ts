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

	test('a cancelled clear and a failed replacement preserve the filtered page, order and write isolation', async () => {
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
		read = async () => page(4, true);
		element('filter-apply').click();
		await timeout(0);
		read = async () => page(3);
		button('Next').click();
		await timeout(0);
		const filtered = ['3', false, 'false', 'true', 'true'];
		assert.deepStrictEqual(state(), filtered);
		const second = queries.at(-1)!;
		assert.ok(second.sql.includes(' DESC LIMIT 101 OFFSET 1'));
		assert.deepStrictEqual(second.values, ['3', '4']);

		const delayed = new DeferredPromise<INyalaResultPage>();
		read = () => delayed.p;
		element('object-filter-clear').click();
		await timeout(0);
		button('Stop').click();
		await timeout(0);
		await delayed.complete(page(1));
		assert.deepStrictEqual(state(), filtered);
		assert.strictEqual(element('object-page').textContent, 'Preview stopped');

		element('object-filter').click();
		change('value', '8');
		read = async () => { throw new Error('Offline'); };
		element('filter-apply').click();
		await timeout(0);
		assert.deepStrictEqual(state(), filtered);
		assert.strictEqual(element('object-page').textContent, 'Offline');
		assert.deepStrictEqual(queries.at(-1)?.values, ['3', '8']);
		read = async () => page(3);
		button('Reload Page').click();
		await timeout(0);
		assert.deepStrictEqual(queries.at(-1), second);
		assert.deepStrictEqual(state(), filtered);

		read = async () => page(1);
		element('object-filter-clear').click();
		await timeout(0);
		assert.deepStrictEqual(state(), original);
		assert.deepStrictEqual(queries.at(-1), queries[0]);
		assert.deepStrictEqual([released, disposed], [7, 7]);
	});
});
