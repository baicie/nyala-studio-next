/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { analyzePlan, comparePlans, type INyalaPlanTable, planBadge } from '../../query/common/nyalaPlanAnalysis.js';

suite('Nyala static plan analysis', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const table: INyalaPlanTable = {
		name: 'orders',
		columns: [{ name: 'id', primaryKey: true }, { name: 'status' }, { name: 'created' }],
		indexes: ['by_status']
	};
	const sql = 'SELECT id FROM orders WHERE status = ?';
	const scan = { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', 'Plan Rows': 42, Filter: 'status = sensitive' };
	const pg = (node: object) => JSON.stringify([{ Plan: node }]);
	const mysql = (node: object) => JSON.stringify({ query_block: node });

	test('PostgreSQL references the numbered plan and matches approved equality and sort columns', () => {
		const plan = pg({ 'Node Type': 'Sort', 'Total Cost': 130.4, 'Sort Key': ['not_shared'], Plans: [scan] });
		const analysis = analyzePlan('postgresql', plan, 'SELECT o.id FROM public.orders AS o WHERE o.status = ? ORDER BY o.created DESC LIMIT ?', { ...table, schema: 'public', indexes: [] });
		assert.strictEqual(analysis.indexSql, 'CREATE INDEX "idx_orders_status_created" ON "public"."orders" ("status", "created");');
		assert.deepStrictEqual(analysis.metrics, { dialect: 'postgresql', scans: 1, indexes: 0, sorts: 1, cost: 130.4 });
		assert.match(analysis.nodes[1], /^P2 ← P1.*Seq Scan.*orders.*42/);
		assert.match(analysis.findings.join(' '), /P2.*orders.*status, created/);
		assert.match(analysis.findings.join(' '), /P1.*sort/);
		assert.doesNotMatch(JSON.stringify(analysis), /sensitive|not_shared|SELECT|LIMIT/);
		assert.strictEqual(planBadge(scan), 'Full scan');
	});

	test('PostgreSQL withholds names and drafts when the selected schema is unverified or conflicts', () => {
		const archive = { ...table, schema: 'archive' };
		for (const [text, node] of [
			[sql, scan],
			[sql, { ...scan, Schema: 'public' }],
			['SELECT id FROM public.orders WHERE status = ?', scan],
			['SELECT id FROM archive.orders WHERE status = ?', { ...scan, Schema: 'public' }],
			['SELECT id FROM archive.orders JOIN public.orders AS other ON orders.id = other.id', scan]
		] as const) {
			const result = analyzePlan('postgresql', pg(node), text, archive);
			assert.strictEqual(result.indexSql, undefined, text);
			assert.match(result.nodes[0], /Seq Scan.*42/);
			assert.match(result.findings.join(' '), /P1 scans a table/);
			assert.match(result.limitations.join(' '), /schema/);
			const indexed = analyzePlan('postgresql', pg({ ...node, 'Node Type': 'Index Scan', 'Index Name': 'by_status' }), text, archive);
			assert.doesNotMatch([...result.nodes, ...indexed.nodes].join(' '), /orders|by_status/);
		}
	});

	test('PostgreSQL accepts a matching schema from the plan or a single qualified source', () => {
		const archive = { ...table, schema: 'archive' };
		for (const [text, node] of [
			[sql, { ...scan, Schema: 'archive' }],
			['SELECT id FROM archive.orders WHERE status = ?', scan]
		] as const) {
			const result = analyzePlan('postgresql', pg(node), text, archive);
			assert.strictEqual(result.indexSql, 'CREATE INDEX "idx_orders_status" ON "archive"."orders" ("status");');
			const indexed = analyzePlan('postgresql', pg({ ...node, 'Node Type': 'Index Scan', 'Index Name': 'by_status' }), text, archive);
			assert.match(indexed.nodes[0], /orders.*by_status/);
		}
	});

	test('comparison counts index accesses and reports only static costs across the same engine', () => {
		const before = analyzePlan('postgresql', pg({ ...scan, 'Total Cost': 56 }), sql);
		const bitmap = pg({ 'Node Type': 'Bitmap Heap Scan', 'Relation Name': 'orders', Schema: 'public', 'Total Cost': 4, Plans: [{ 'Node Type': 'Bitmap Index Scan', 'Index Name': 'by_status' }] });
		const after = analyzePlan('postgresql', bitmap, sql, { ...table, schema: 'public' });
		assert.strictEqual(after.indexSql, undefined);
		assert.match(after.nodes[1], /by_status/);
		assert.doesNotMatch(analyzePlan('postgresql', bitmap, sql, { ...table, schema: 'archive' }).nodes.join(' '), /orders|by_status/);
		assert.match(comparePlans(before, after).join(' '), /1 → 0.*0 → 1.*estimated cost 56 → 4.*runtime/);
		assert.doesNotMatch(comparePlans(before, analyzePlan('mysql', mysql({ select_id: 1 }), sql)).join(' '), /→/);
		assert.doesNotMatch(comparePlans(before, analyzePlan('postgresql', '{}', sql)).join(' '), /→/);
	});

	test('MySQL follows tree order and treats possible keys and full index scans separately', () => {
		const access = { access_type: 'ALL', table_name: 'orders', rows_examined_per_scan: 180, attached_condition: 'sensitive' };
		const plan = mysql({ cost_info: { query_cost: '1.22' }, ordering_operation: { using_filesort: true, nested_loop: [{ table: access }] } });
		const analysis = analyzePlan('mysql', plan, sql + ' ORDER BY created', { ...table, schema: 'shop', indexes: [] });
		assert.match(analysis.nodes[4], /^P5 ← P4.*table ALL.*180/);
		assert.match(analysis.nodes[2], /ordering_operation.*using_filesort/);
		assert.strictEqual(analysis.metrics?.cost, 1.22);
		assert.strictEqual(analysis.metrics?.sorts, 1);
		assert.strictEqual(analysis.indexSql, 'CREATE INDEX `idx_orders_status_created` ON `shop`.`orders` (`status`, `created`);');
		assert.doesNotMatch(JSON.stringify(analysis), /sensitive/);
		const possible = analyzePlan('mysql', mysql({ table: { ...access, possible_keys: ['not_shared'] } }), sql, table);
		assert.strictEqual(possible.indexSql, undefined);
		assert.match(possible.findings.join(' '), /possible keys/);
		assert.doesNotMatch(JSON.stringify(possible), /not_shared/);
		const indexed = analyzePlan('mysql', mysql({ table: { ...access, access_type: 'index', key: 'by_status' } }), sql, { ...table, indexes: ['orders.by_status'] });
		assert.strictEqual(indexed.indexSql, undefined);
		assert.match(indexed.nodes[1], /Full index scan.*by_status/);
		assert.strictEqual(indexed.metrics?.scans, 0);
		assert.strictEqual(indexed.metrics?.indexes, 1);
	});

	test('offers a projection check independently of an index and suppresses name collisions', () => {
		const plan = [{ id: 3, parent: 0, detail: 'SCAN orders' }];
		const wildcard = 'SELECT * FROM orders WHERE status = ?';
		const result = analyzePlan('sqlite', plan, wildcard, { ...table, indexes: ['IDX_ORDERS_STATUS'] });
		assert.strictEqual(result.indexSql, undefined);
		assert.match(result.findings.join(' '), /P1.*wildcard projection/);
		assert.match(result.limitations.join(' '), /cannot prove an index is missing/);
		assert.doesNotMatch(analyzePlan('sqlite', plan, wildcard + '; SELECT ?').findings.join(' '), /wildcard projection/);
	});

	test('SQLite recognizes B-trees, named indexes, primary key lookup and non-sequential row IDs', () => {
		const before = analyzePlan('sqlite', [{ id: 2, parent: 0, detail: 'SCAN orders' }, { id: 16, parent: 0, detail: 'USE TEMP B-TREE FOR ORDER BY' }], sql + ' ORDER BY created', { ...table, schema: 'main', indexes: [] });
		assert.strictEqual(before.indexSql, 'CREATE INDEX "main"."idx_orders_status_created" ON "orders" ("status", "created");');
		const after = analyzePlan('sqlite', [
			{ id: 4, parent: 0, detail: 'SEARCH orders USING COVERING INDEX by_status (status=sensitive)' },
			{ id: 9, parent: 4, detail: 'SEARCH orders USING INTEGER PRIMARY KEY (rowid=?)' }
		], sql, table);
		assert.match(after.nodes[0], /by_status/);
		assert.match(after.nodes[1], /^P2 ← P1/);
		assert.doesNotMatch(JSON.stringify(after), /sensitive/);
		assert.strictEqual(after.indexSql, undefined);
		assert.match(comparePlans(before, after).join(' '), /1 → 0.*0 → 2.*1 → 0/);
	});

	test('rejects ambiguous query shapes, mismatched metadata, primary keys and conflicting names', () => {
		const plan = pg({ ...scan, Schema: 'public' });
		for (const text of [undefined, sql + '; SELECT ?', sql + ' OR id = ?', sql + ' ORDER BY created', 'SELECT * FROM orders',
			'SELECT * FROM orders WHERE id = ?', 'SELECT * FROM orders WHERE absent = ?', 'SELECT * FROM orders WHERE x.status = ?',
			'SELECT * FROM orders JOIN other ON orders.id = other.id WHERE status = ?', 'SELECT * FROM orders WHERE lower(status) = ?',
			'SELECT * FROM other.orders WHERE status = ?', 'SELECT * FROM orders WHERE status = \'sensitive\'']) {
			assert.strictEqual(analyzePlan('postgresql', plan, text, { ...table, schema: 'public' }).indexSql, undefined, text);
		}
		for (const metadata of [{ ...table, schema: 'x"; DROP TABLE orders; --' }, { ...table, name: 'other' }, { ...table, indexes: ['idx_orders_status'] }]) {
			assert.strictEqual(analyzePlan('postgresql', plan, sql, { schema: 'public', ...metadata }).indexSql, undefined);
		}
		assert.strictEqual(analyzePlan('postgresql', pg({ ...scan, Schema: 'another' }), sql, { ...table, schema: 'public' }).indexSql, undefined);
		assert.strictEqual(analyzePlan('postgresql', pg(scan), sql).indexSql, undefined);
	});

	test('unknown labels, raw predicates and unapproved identifiers stay out of evidence', () => {
		const node = { 'Node Type': 'sensitive', 'Index Name': 'private_name', Alias: 'sensitive', 'Relation Name': 'other', 'Plan Rows': '1;SELECT', 'Total Cost': 'sensitive' };
		const plans = [
			analyzePlan('postgresql', pg(node), sql, table),
			analyzePlan('mysql', mysql({ sensitive: { table_name: 'other', access_type: 'sensitive', key: 'private_name' } }), sql, table),
			analyzePlan('sqlite', [{ id: 1, parent: 0, detail: 'SCAN other USING INDEX private_name (id=sensitive)' }], sql, table)
		];
		for (const result of plans) {
			assert.doesNotMatch(JSON.stringify(result), /sensitive|\bother\b|private_name|SELECT/);
			assert.strictEqual(result.indexSql, undefined);
		}
	});

	test('fails closed on malformed, mismatched or oversized input without partial advice', () => {
		for (const result of [
			analyzePlan('postgresql', '{', sql),
			analyzePlan('postgresql', pg({ ...scan, Plans: [{}] }), sql),
			analyzePlan('mysql', pg(scan), sql),
			analyzePlan('mysql', mysql({ nested_loop: Array(256).fill({ table: {} }) }), sql),
			analyzePlan('sqlite', pg(scan), sql),
			analyzePlan('sqlite', [{ id: 7, parent: 7, detail: 'SCAN orders' }], sql),
			analyzePlan('sqlite', [{ id: 7, parent: 0, detail: 'x'.repeat(2049) }], sql)
		]) {
			assert.strictEqual(result.nodes.length, 0);
			assert.strictEqual(result.findings.length, 0);
			assert.strictEqual(result.indexSql, undefined);
			assert.ok(result.limitations.length > 0);
		}
	});
});
