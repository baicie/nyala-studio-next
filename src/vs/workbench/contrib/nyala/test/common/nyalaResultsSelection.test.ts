/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { INyalaQueryResultsState } from '../../query/common/nyalaQueryResultsService.js';
import { cellText, INyalaGridSelection, isSelectionRetained, selectionText } from '../../query/common/nyalaResultsSelection.js';

suite('Nyala results selection', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const state: INyalaQueryResultsState = {
		queryId: 'q_1', resultId: 'r_1', elapsedMs: 1, connectionName: 'db', phase: 'ready',
		hasMore: true, rowOffset: 100, canCancel: true,
		rowCountEstimate: undefined, message: undefined, resultIndex: 1, resultCount: 1,
		columns: [
			{ ordinal: 2, name: 'a\t"b"', nativeType: 'TEXT' },
			{ ordinal: 1, name: 'same', nativeType: 'INTEGER' },
			{ ordinal: 0, name: 'same', nativeType: 'BLOB' },
		],
		rows: [
			[{ type: 'null' }, { type: 'int64', text: '9223372036854775807' }, { type: 'string', value: 'a\t"b"\r\nc' }],
			[{ type: 'bytes', encoding: 'base64', data: 'AA==' }, { type: 'int64', text: '42' }, { type: 'string', value: '' }],
		],
	};

	function select(row: number, column: number, endRow = row, endColumn = column): INyalaGridSelection {
		return { anchor: { row, column }, active: { row: endRow, column: endColumn } };
	}

	test('a single cell copies its exact display text including whitespace or an empty string', () => {
		assert.strictEqual(selectionText(state, select(100, 0), false), 'a\t"b"\r\nc');
		assert.strictEqual(selectionText(state, select(101, 0), false), '');
		assert.strictEqual(selectionText(state, select(100, 2), false), 'NULL');
	});

	test('reverse ranges use absolute rows, display order and ordinals despite duplicate names', () => {
		const range = select(101, 2, 100, 1);
		assert.ok(isSelectionRetained(state, range));
		const values = '9223372036854775807\tNULL\n42\t<bytes:base64:4>';
		assert.strictEqual(selectionText(state, range, true), 'same\tsame\n' + values);
		assert.strictEqual(selectionText(state, select(100, 2, 101, 1), false), values);
	});

	test('TSV quotes tabs, quotes and line breaks in headers and values', () => {
		assert.strictEqual(selectionText(state, select(100, 0), true), '"a\t""b"""\n"a\t""b""\r\nc"');
		const special: INyalaQueryResultsState = {
			...state,
			rows: ['a\rb', 'a\nb', 'a\tb', 'a"b'].map(value => [{ type: 'string', value }]),
		};
		assert.strictEqual(selectionText(special, select(100, 2, 103, 2), false), '"a\rb"\n"a\nb"\n"a\tb"\n"a""b"');
	});

	test('eviction invalidates the entire range while retained absolute rows stay selected', () => {
		const advanced = { ...state, rowOffset: 101, rows: state.rows.slice(1) };
		for (const range of [select(100, 0, 101, 2), select(101, 2, 100, 0), select(102, 0), select(101, -1), select(101, 3), select(101, 0.5)]) {
			assert.strictEqual(isSelectionRetained(advanced, range), false);
			assert.strictEqual(selectionText(advanced, range, true), undefined);
		}
		assert.strictEqual(selectionText(advanced, select(101, 1), false), '42');
	});

	test('a missing cell inside a rectangle never yields a partial copy', () => {
		const incomplete = { ...state, rows: [state.rows[0], state.rows[0].slice(0, 1), state.rows[1]] };
		assert.strictEqual(selectionText(incomplete, select(100, 1, 102, 2), false), undefined);
		assert.strictEqual(selectionText(incomplete, select(101, 0), true), undefined);
	});

	test('cell display preserves decimal precision, dates and binary summaries', () => {
		assert.strictEqual(cellText({ type: 'decimal', text: '10.00100' }), '10.00100');
		assert.strictEqual(cellText({ type: 'timestampTz', iso: '2026-01-01T00:00:00+08:00' }), '2026-01-01T00:00:00+08:00');
		assert.strictEqual(cellText({ type: 'date', iso: '2026-01-01' }), '2026-01-01');
		assert.strictEqual(cellText({ type: 'bytes', encoding: 'base64', data: '' }), '<bytes:base64:0>');
		assert.strictEqual(cellText({ type: 'bool', value: false }), 'false');
		assert.strictEqual(cellText({ type: 'float64', value: 0.25 }), '0.25');
	});
});
