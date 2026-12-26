/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { isMacintosh } from '../../../../../base/common/platform.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { NyalaResultsGrid } from '../../query/browser/nyalaResultsGrid.js';
import { INyalaQueryResultsState } from '../../query/common/nyalaQueryResultsService.js';

suite('Nyala results grid', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	const command = isMacintosh ? { metaKey: true } : { ctrlKey: true };

	function createGrid(next: () => void = () => assert.fail('selection must not fetch a page')) {
		const root = append(mainWindow.document.body, $('.nyala-results'));
		root.style.cssText = 'width: 640px; height: 260px; position: absolute; top: 0;';
		store.add(toDisposable(() => root.remove()));
		const copied: string[] = [];
		const grid = store.add(new NyalaResultsGrid(root, next, text => copied.push(text)));
		const scroller = root.querySelector<HTMLElement>('.nyala-results-table-container')!;
		const keydown = (key: string, keyCode: number, modifiers: KeyboardEventInit = {}) => {
			scroller.dispatchEvent(new mainWindow.KeyboardEvent('keydown', { key, keyCode, bubbles: true, cancelable: true, ...modifiers }));
		};
		const mouse = (type: 'mousedown' | 'mousemove' | 'mouseup', row: number, column: number, shiftKey = false) => {
			const cell = scroller.querySelector<HTMLElement>(`.nyala-results-row[aria-rowindex="${row + 2}"] .nyala-results-cell[aria-colindex="${column + 2}"]`)!;
			cell.dispatchEvent(new mainWindow.MouseEvent(type, { bubbles: true, cancelable: true, buttons: type === 'mouseup' ? 0 : 1, shiftKey }));
		};
		const click = (row: number, column: number, shiftKey = false) => {
			mouse('mousedown', row, column, shiftKey);
			mouse('mouseup', row, column, shiftKey);
		};
		const selected = () => [...scroller.querySelectorAll('.nyala-results-cell[aria-selected="true"]')].map(cell => cell.textContent);
		return { root, grid, scroller, copied, keydown, mouse, click, selected };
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
		const { root, grid, scroller } = createGrid(() => assert.fail('no demand before scrolling'));
		grid.update(state(0), 'db');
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

	test('keyboard selection copies duplicate columns by ordinal with optional headers and Escape clears it', () => {
		const { grid, keydown, selected, copied } = createGrid();
		grid.update(state(0), 'db');
		keydown('ArrowRight', 39);
		assert.deepStrictEqual(selected(), ['0']);
		keydown('ArrowRight', 39, { shiftKey: true });
		keydown('ArrowDown', 40, { shiftKey: true });
		assert.deepStrictEqual(selected(), ['0', '1', '100', '101']);
		keydown('c', 67, command);
		keydown('C', 67, { ...command, shiftKey: true });
		keydown('Escape', 27);
		grid.copy(false);
		assert.deepStrictEqual({ copied, selected: selected(), active: grid.hasSelection }, {
			copied: ['0\t1\n100\t101', 'same\tsame\n0\t1\n100\t101'], selected: [], active: false
		});
	});

	test('reverse drag and Shift click survive loading and virtualization on both axes', () => {
		const { grid, scroller, mouse, click, selected, copied } = createGrid();
		const loaded = state(0);
		const data = { ...loaded, rows: loaded.rows.slice(0, 300) };
		grid.update(data, 'db');
		mouse('mousedown', 2, 1);
		mouse('mousemove', 1, 0);
		mouse('mouseup', 1, 0);
		assert.deepStrictEqual(selected(), ['100', '101', '200', '201']);
		click(0, 0, true);
		scroller.scrollTop = 5000;
		scroller.scrollLeft = scroller.scrollWidth;
		grid.update({ ...data, phase: 'loading' }, 'db');
		assert.deepStrictEqual(selected(), []);
		assert.strictEqual(grid.hasSelection, true);
		grid.update(loaded, 'db');
		grid.copy(false);
		assert.deepStrictEqual(copied, ['0\t1\n100\t101\n200\t201']);
	});

	test('eviction preserves absolute selection until any part expires and switching results clears it', () => {
		const { grid, click, copied, scroller } = createGrid();
		const changes: string[] = [];
		store.add(grid.onDidChangeSelection(change => changes.push(change)));
		grid.update(state(0), 'db');
		click(1, 1);
		const firstId = scroller.getAttribute('aria-activedescendant');
		click(2, 1, true);
		assert.notStrictEqual(scroller.getAttribute('aria-activedescendant'), firstId);
		assert.strictEqual(scroller.getAttribute('role'), 'grid');
		const active = scroller.querySelector('[role="gridcell"][id]');
		assert.ok(active && active.id === scroller.getAttribute('aria-activedescendant'));
		grid.update(state(1), 'db');
		grid.copy(false);
		grid.update(state(2), 'db');
		assert.strictEqual(grid.hasSelection, false);
		grid.copy(false);
		click(2, 0);
		assert.strictEqual(grid.hasSelection, true);
		grid.update({ ...state(2), resultId: 'r_2' }, 'db');
		grid.copy(true);
		assert.deepStrictEqual({ copied, active: grid.hasSelection }, { copied: ['101\n201'], active: false });
		assert.deepStrictEqual(changes, ['selected', 'expired', 'selected', 'cleared']);
		assert.strictEqual(scroller.hasAttribute('aria-activedescendant'), false);
	});

	test('select all copies only retained cells, including offscreen rows and columns, without fetching more', () => {
		const { grid, keydown, copied } = createGrid();
		const data = state(120);
		grid.update({ ...data, rows: data.rows.slice(0, 40) }, 'db');
		keydown('a', 65, command);
		keydown('c', 67, command);
		const lines = copied[0].split('\n');
		assert.deepStrictEqual([copied.length, lines.length, lines[0].split('\t')[0], lines.at(-1)?.split('\t').at(-1)], [1, 40, '12000', '15999']);
	});

	test('an empty cell writes an empty string but an incomplete range never overwrites the clipboard', () => {
		const { grid, click, copied } = createGrid();
		const data = state(0);
		grid.update({ ...data, columns: data.columns.slice(0, 1), rows: [[{ type: 'string', value: '' }], [], [data.rows[2][0]]] }, 'db');
		click(0, 0);
		grid.copy(false);
		click(2, 0, true);
		grid.copy(true);
		assert.deepStrictEqual(copied, ['']);
	});

	test('only requests another page on forward scroll and renders data as text', async () => {
		let calls = 0;
		const { root, grid, scroller } = createGrid(() => calls++);
		const data = state(0);
		grid.update({ ...data, rows: [[{ type: 'string', value: '<b>literal</b>' }, { type: 'null' }, { type: 'string', value: '' }], ...data.rows.slice(1)] }, 'db');
		assert.strictEqual(root.querySelector('.nyala-results-cell')?.textContent, '<b>literal</b>');
		assert.ok(!root.querySelector('b'));
		assert.ok(root.querySelector('.nyala-results-null'));
		assert.ok(root.querySelector('.nyala-results-cell[aria-label="Empty string"]'));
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
