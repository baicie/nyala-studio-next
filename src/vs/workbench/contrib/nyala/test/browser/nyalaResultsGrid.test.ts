/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { NyalaResultsGrid } from '../../query/browser/nyalaResultsGrid.js';
import { INyalaQueryResultsState } from '../../query/common/nyalaQueryResultsService.js';

suite('Nyala results grid', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	function createGrid(next: () => void) {
		const root = append(mainWindow.document.body, $('.nyala-results'));
		root.style.cssText = 'width: 640px; height: 260px; position: absolute; top: 0;';
		store.add(toDisposable(() => root.remove()));
		const grid = store.add(new NyalaResultsGrid(root, next));
		return { root, grid };
	}

	function state(offset: number): INyalaQueryResultsState {
		const columns = Array.from({ length: 100 }, (_, ordinal) => ({ ordinal, name: 'same', nativeType: 'INTEGER' }));
		return {
			queryId: 'q_1', resultId: 'r_1', elapsedMs: 12, connectionName: 'db', phase: 'ready',
			columns, hasMore: true, rowOffset: offset, canCancel: true,
			rowCountEstimate: undefined, message: undefined, resultIndex: 1, resultCount: 1,
			rows: Array.from({ length: 400 }, (_, index) => columns.map(col => ({ type: 'int64', text: String((offset + index) * 100 + col.ordinal) }))),
		};
	}

	test('virtualizes both axes, preserves absolute rows on eviction and resets for another result', () => {
		const { root, grid } = createGrid(() => assert.fail('no demand before scrolling'));
		grid.update(state(0), 'db');
		const scroller = root.querySelector<HTMLElement>('.nyala-results-table-container')!;
		assert.ok(root.querySelectorAll('.nyala-results-row').length < 30);
		assert.ok(root.querySelectorAll('.nyala-results-column').length < 12);
		assert.strictEqual(root.querySelector('.nyala-results-cell')?.textContent, '0');
		scroller.scrollTop = 5000;
		scroller.scrollLeft = scroller.scrollWidth;
		grid.update(state(0), 'db');
		const first = root.querySelector('.nyala-results-row')?.getAttribute('aria-rowindex');
		assert.ok(Number(first) > 120);
		assert.ok(root.querySelector('.nyala-results-row [aria-colindex="101"]'));
		grid.update(state(100), 'db');
		assert.strictEqual(root.querySelector('.nyala-results-row')?.getAttribute('aria-rowindex'), first);
		grid.update({ ...state(0), resultId: 'r_2' }, 'db');
		assert.strictEqual(scroller.scrollTop, 0);
		assert.strictEqual(scroller.scrollLeft, 0);
	});

	test('only requests another page on forward scroll and renders data as text', async () => {
		let calls = 0;
		const { root, grid } = createGrid(() => calls++);
		const data = state(0);
		grid.update({ ...data, rows: [[{ type: 'string', value: '<b>literal</b>' }, { type: 'null' }, { type: 'string', value: '' }], ...data.rows.slice(1)] }, 'db');
		assert.strictEqual(root.querySelector('.nyala-results-cell')?.textContent, '<b>literal</b>');
		assert.ok(!root.querySelector('b'));
		assert.ok(root.querySelector('.nyala-results-null'));
		assert.ok(root.querySelector('.nyala-results-cell[aria-label="Empty string"]'));
		const scroller = root.querySelector<HTMLElement>('.nyala-results-table-container')!;
		scroller.scrollTop = scroller.scrollHeight;
		scroller.dispatchEvent(new mainWindow.Event('scroll'));
		await new Promise<void>(resolve => mainWindow.requestAnimationFrame(() => resolve()));
		assert.strictEqual(calls, 1);
		scroller.scrollLeft = 1000;
		scroller.dispatchEvent(new mainWindow.Event('scroll'));
		await new Promise<void>(resolve => mainWindow.requestAnimationFrame(() => resolve()));
		assert.strictEqual(calls, 1);
	});
});
