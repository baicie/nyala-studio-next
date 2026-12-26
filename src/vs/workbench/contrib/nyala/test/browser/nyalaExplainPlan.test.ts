/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $ } from '../../../../../base/browser/dom.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { renderExplainPlan } from '../../query/browser/nyalaExplainPlan.js';

suite('Nyala PostgreSQL plans', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('renders nested operators and costs while keeping database text inert', () => {
		const root = $('div');
		const scan = { 'Node Type': 'Index Scan', 'Relation Name': '<b>orders</b>', Filter: '<img src=x>', 'Plan Width': 10, 'Plan Rows': 22, 'Startup Cost': 1, 'Total Cost': 35 };
		renderExplainPlan(root, JSON.stringify([{ Plan: { 'Node Type': 'Limit', Plans: [scan] } }]));
		assert.strictEqual(root.querySelectorAll('details > details').length, 1);
		assert.match(root.textContent!, /Limit.*Index Scan.*<b>orders<\/b>.*35.*22.*<img src=x>/);
		assert.strictEqual(root.querySelector('img, b'), null);
	});

	test('unsupported or excessively wide plans show the original without a partial tree', () => {
		const root = $('div');
		for (const json of ['{}', '<b>broken</b>', JSON.stringify([{ Plan: { 'Node Type': 'Append', Plans: Array(1000).fill({ 'Node Type': 'Result' }) } }])]) {
			renderExplainPlan(root, json);
			assert.strictEqual(root.querySelector('details'), null);
			assert.strictEqual(root.querySelector('pre')?.textContent, json);
		}
	});
});
