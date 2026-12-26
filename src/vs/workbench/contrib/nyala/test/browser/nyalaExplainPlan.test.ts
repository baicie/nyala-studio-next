/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $ } from '../../../../../base/browser/dom.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { renderExplainPlan } from '../../query/browser/nyalaExplainPlan.js';

suite('Nyala query plans', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('renders nested operators and costs while keeping database text inert', () => {
		const root = $('div');
		const scan = { 'Node Type': 'Index Scan', 'Relation Name': '<b>orders</b>', Filter: '<img src=x>', 'Plan Width': 10, 'Plan Rows': 22, 'Startup Cost': 1, 'Total Cost': 35 };
		renderExplainPlan(root, JSON.stringify([{ Plan: { 'Node Type': 'Limit', Plans: [scan] } }]));
		assert.strictEqual(root.querySelectorAll('details > details').length, 1);
		assert.match(root.textContent!, /Limit.*Index Scan.*<b>orders<\/b>.*35.*22.*<img src=x>/);
		assert.strictEqual(root.querySelector('img, b'), null);
	});

	test('renders MySQL query blocks, loops, costs and escaped table details', () => {
		const root = $('div');
		const table = { table_name: '<b>orders</b>', access_type: 'ref', key: 'by_id', rows_examined_per_scan: 23, rows_produced_per_join: 19, filtered: '82.00', attached_condition: '<img src=x>', used_columns: ['id', 'name'] };
		renderExplainPlan(root, JSON.stringify({ query_block: { select_id: 1, cost_info: { query_cost: '5.30' }, ordering_operation: { using_filesort: false, nested_loop: [{ table }, { table: { table_name: 'other' } }] } } }));
		assert.ok(root.querySelector('details > details'));
		assert.match(root.querySelector('summary')!.textContent!, /query_block.*5\.30/);
		assert.match(root.textContent!, /ordering_operation.*using_filesort.*false.*nested_loop.*<b>orders<\/b>.*ref.*by_id/);
		assert.match(root.textContent!, /23.*19.*82\.00.*<img src=x>.*id, name.*other/);
		assert.strictEqual(root.querySelector('img, b, pre'), null);
	});

	test('a MySQL constant select displays its optimizer message', () => {
		const root = $('div');
		renderExplainPlan(root, JSON.stringify({ query_block: { select_id: 1, message: 'No tables used' } }));
		assert.match(root.querySelector('details')!.textContent!, /No tables used/);
	});

	test('unsupported or excessively wide plans show the original without a partial tree', () => {
		const root = $('div');
		for (const json of ['{}', '<b>broken</b>', '{"query_block":null}', JSON.stringify({ query_block: { nested_loop: Array(1000).fill({ table: { table_name: 'x' } }) } }), JSON.stringify([{ Plan: { 'Node Type': 'Append', Plans: Array(1000).fill({ 'Node Type': 'Result' }) } }])]) {
			renderExplainPlan(root, json);
			assert.strictEqual(root.querySelector('details'), null);
			assert.strictEqual(root.querySelector('pre')?.textContent, json);
		}
	});
});
