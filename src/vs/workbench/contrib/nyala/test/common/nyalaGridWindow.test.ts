/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { gridJson, gridSelectionText, projectGridWindow } from '../../query/common/nyalaGridWindow.js';
import { INyalaQueryResultsState } from '../../query/common/nyalaQueryResultsService.js';
import { INyalaGridSelection } from '../../query/common/nyalaResultsSelection.js';

suite('Nyala result window operations', () => {
	ensureNoDisposablesAreLeakedInTestSuite();
	const state = (rows: readonly NyalaCell[][]): INyalaQueryResultsState => ({
		queryId: 'q', resultId: 'r', elapsedMs: 1, connectionName: 'test', phase: 'ready',
		rowCountEstimate: undefined, rowOffset: 50, hasMore: true, canCancel: true, resultIndex: 1, resultCount: 1, message: undefined,
		columns: rows[0].map((cell, ordinal) => ({ ordinal, name: 'same', nativeType: cell.type })), rows,
	});
	const selection = (row: number, column: number): INyalaGridSelection => ({ anchor: { row: 50, column: 0 }, active: { row, column } });
	const text = (value: string): NyalaCell => ({ type: 'string', value });

	test('preserves exact numeric order and row identities without changing the cache or fetching outside it', () => {
		const result = state(['9007199254740993', '9007199254740992', '0.000000012', '-10.2', '-10.19', '0.0', '1.2e-9'].map(value => [{ type: 'decimal', text: value }]));
		const { view, rowNumbers } = projectGridWindow(result, { sort: { ordinal: 0, direction: 'ascending' } });
		assert.deepStrictEqual(rowNumbers, [53, 54, 55, 56, 52, 51, 50]);
		assert.strictEqual(view.rows[0], result.rows[3]);
		assert.strictEqual(view.rowOffset, 0);
		assert.strictEqual(projectGridWindow(result, {}).view, result);
	});

	test('combines filters by original ordinal and moves a pinned column before visible columns', () => {
		const result = state([[text('Alpha'), text('a'), { type: 'int64', text: '12' }], [text('beta'), text('b'), { type: 'int64', text: '3' }], [text('Alpha'), { type: 'null' }, { type: 'int64', text: '2' }]]);
		const { view, rowNumbers } = projectGridWindow(result, {
			pinned: 2, hidden: new Set([1]), filters: new Map([
				[0, { operator: 'contains', value: 'AL' }], [2, { operator: 'greater', value: '2' }],
			]),
		});
		assert.deepStrictEqual(view.columns.map(c => c.ordinal), [2, 0]);
		assert.deepStrictEqual(rowNumbers, [50]);
		assert.strictEqual(gridSelectionText(view, { anchor: { row: 0, column: 0 }, active: { row: 0, column: 1 } }, 'json'), '[{"same":"12","same (2)":"Alpha"}]');
		assert.deepStrictEqual(projectGridWindow(result, { filters: new Map([[1, { operator: 'null', value: '' }]]) }).rowNumbers, [52]);
	});

	test('copies exact values, distinguishes null and empty, quotes SQL, and protects spreadsheet strings', () => {
		const result = state([
			[text('O\'Brien'), { type: 'int64', text: '9223372036854775807' }, { type: 'null' }],
			[text('  =A2'), { type: 'bool', value: true }, text('')],
		]);
		const span = selection(51, 2);
		assert.strictEqual(gridSelectionText({ ...result, dialect: 'postgresql' }, span, 'sql'), 'SELECT \'O\'\'Brien\' AS "same", 9223372036854775807 AS "same", NULL AS "same"\nUNION ALL\nSELECT \'  =A2\', TRUE, \'\';');
		assert.strictEqual(gridSelectionText(result, span, 'csv'), '"same","same","same"\r\n"O\'Brien",9223372036854775807,\r\n"\'  =A2",true,""');
		assert.deepStrictEqual(JSON.parse(gridSelectionText(result, span, 'json')!), [
			{ same: 'O\'Brien', 'same (2)': '9223372036854775807', 'same (3)': null },
			{ same: '  =A2', 'same (2)': true, 'same (3)': '' },
		]);
		const escaped = state([[text('<button>|\n#')]]);
		assert.ok(gridSelectionText(escaped, selection(50, 0), 'markdown')?.includes('&lt;button&gt;\\|<br>#'));
		const link = state([[text('[link](unsafe)')]]);
		assert.ok(gridSelectionText(link, selection(50, 0), 'markdown')?.includes('\\[link\\](unsafe)'));
	});

	test('SQLite multi-row SQL exceeds 500 rows without compound SELECT terms and preserves duplicate labels', () => {
		const result = state(Array.from({ length: 501 }, (_, i) => [text(String(i)), text('O\'Brien')]));
		const sql = gridSelectionText({ ...result, dialect: 'sqlite' }, selection(550, 1), 'sql')!;
		assert.ok(sql.startsWith('SELECT column1 AS "same", column2 AS "same"\nFROM (VALUES\n'));
		assert.ok(sql.endsWith('(\'500\', \'O\'\'Brien\'));'));
		assert.strictEqual(sql.split('\n').length, 503);
		assert.ok(!sql.includes('UNION ALL'));
		const large = state([[text('字'.repeat(350000))]]);
		assert.strictEqual(gridSelectionText(large, selection(50, 0), 'sql'), undefined);
	});

	test('rejects missing, invalid or oversize output and encodes binary literals by dialect', () => {
		const bytes = state([[{ type: 'bytes', encoding: 'base64', data: 'AQI=' }]]);
		assert.strictEqual(gridSelectionText(bytes, selection(50, 0), 'sql'), undefined);
		assert.match(gridSelectionText({ ...bytes, dialect: 'postgresql' }, selection(50, 0), 'sql')!, /^SELECT decode\('0102', 'hex'\)/);
		assert.match(gridSelectionText({ ...bytes, dialect: 'sqlite' }, selection(50, 0), 'sql')!, /^SELECT X'0102'/);
		assert.strictEqual(gridSelectionText(bytes, selection(51, 0), 'json'), undefined);
		assert.strictEqual(gridSelectionText(state([[text('x'.repeat(2100000))]]), selection(50, 0), 'csv'), undefined);
		assert.strictEqual(gridSelectionText(state([[{ type: 'decimal', text: '1; DELETE FROM t' }]]), selection(50, 0), 'sql'), undefined);
		const escaped = state([[text('x\\\' ; --')]]);
		assert.match(gridSelectionText({ ...escaped, dialect: 'mysql' }, selection(50, 0), 'sql')!, /^SELECT CONVERT\(X'[0-9a-f]+' USING utf8mb4\) AS `same`;/);
	});

	test('JSON formatting keeps large numeric tokens and duplicate keys, rejects invalid and deep input', () => {
		const json = '{"id":9223372036854775807,"id":[1.23000,true]}';
		const parsed = gridJson(json)!;
		assert.strictEqual(parsed.root.children?.length, 2);
		assert.strictEqual(parsed.formatted.replace(/\s/g, ''), json);
		for (const invalid of ['[1,]', '{"x":1/*x*/}', 'not json', '['.repeat(10000) + ']'.repeat(10000)]) {
			assert.strictEqual(gridJson(invalid), undefined);
		}
	});
});
