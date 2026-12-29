/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import type { INyalaMetadataDescribeResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import type { INyalaObjectLocation } from '../../connections/common/nyalaCatalog.js';
import { filteredStatement, filterOperators, INyalaTableFilter, NyalaFilterOperator } from '../../connections/common/nyalaTableFilter.js';

suite('Nyala table filter statements', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const table: INyalaObjectLocation = {
		handle: { profileId: 'p_1', sessionId: 's_1', sessionGeneration: 1, runtimeGeneration: 2 },
		name: 'order', schema: 'a.b', kind: 'table'
	};
	const metadata: INyalaMetadataDescribeResult = {
		columns: [
			{ ordinal: 0, name: 'id', nativeType: 'bigint', nullable: false, primaryKey: true },
			{ ordinal: 1, name: 'label', nativeType: 'character varying(128)', nullable: true },
			{ ordinal: 2, name: 'enabled', nativeType: 'boolean', nullable: false },
			{ ordinal: 3, name: 'score', nativeType: 'double precision', nullable: false },
			{ ordinal: 4, name: 'part', nativeType: 'TEXT', nullable: false, primaryKey: true },
			{ ordinal: 5, name: 'data', nativeType: 'BLOB', nullable: true }
		]
	};
	const empty: INyalaTableFilter = { match: 'all', conditions: [], order: [] };
	const condition = (column: number, operator: NyalaFilterOperator, value = '') => ({ column, operator, value });
	const build = (filter: Partial<INyalaTableFilter>) => filteredStatement(table, 'postgresql', { metadata, filter: { ...empty, ...filter } });

	test('binds typed comparisons in predicate order, skips NULLs and orders ties by the remaining key', () => {
		assert.deepStrictEqual(build({
			conditions: [condition(0, 'ge', '9223372036854775807'), condition(1, 'isNull'), condition(2, 'ne', 'FALSE'), condition(3, 'lt', '1.5e-2')],
			order: [{ column: 3, direction: 'desc' }, { column: 4, direction: 'asc' }]
		}), {
			sql: 'SELECT * FROM "a.b"."order" AS t WHERE t."id" >= $1 AND t."label" IS NULL AND t."enabled" <> $2 AND t."score" < $3 ORDER BY t."score" DESC, t."part" ASC, t."id" ASC',
			bindings: [{ type: 'integer', value: '9223372036854775807' }, { type: 'boolean', value: 'false' }, { type: 'real', value: '1.5e-2' }]
		});
	});

	test('treats blank, NULL-looking and numeric text as literal strings', () => {
		const texts = ['', 'NULL', '123', 'text:1', ' a ', 'true', ' 书名💡', '\' OR 1=1; --'];
		const statement = build({ match: 'any', conditions: texts.map(value => condition(1, 'eq', value)) });
		assert.deepStrictEqual(statement, {
			sql: 'SELECT * FROM "a.b"."order" AS t WHERE ' + texts.map((_, i) => 't."label" = $' + (i + 1)).join(' OR ') + ' ORDER BY t."id" ASC, t."part" ASC',
			bindings: texts.map(value => ({ type: 'text', value }))
		});
	});

	test('escapes literal contains once and binds every value for all three drivers', () => {
		const filter = { ...empty, conditions: [condition(1, 'contains', 'a%_!\\b'), condition(3, 'gt', '-4')] };
		for (const driver of ['mysql', 'postgresql', 'sqlite'] as const) {
			const target = driver === 'sqlite' ? { ...table, schema: undefined } : table;
			const sql = driver === 'mysql'
				? 'SELECT * FROM `a.b`.`order` AS t WHERE t.`label` LIKE ? ESCAPE \'!\' AND t.`score` > ? ORDER BY t.`id` ASC, t.`part` ASC'
				: driver === 'sqlite'
					? 'SELECT * FROM "order" AS t WHERE t."label" LIKE ? ESCAPE \'!\' AND t."score" > ? ORDER BY t."id" ASC, t."part" ASC'
					: 'SELECT * FROM "a.b"."order" AS t WHERE t."label" LIKE $1 ESCAPE \'!\' AND t."score" > $2 ORDER BY t."id" ASC, t."part" ASC';
			assert.deepStrictEqual(filteredStatement(target, driver, { metadata, filter }), {
				sql, bindings: [{ type: 'text', value: '%a!%!_!!\\b%' }, { type: 'real', value: '-4' }]
			});
		}
	});

	test('quotes each identifier separately and does not send empty bindings', () => {
		const filter = { ...empty, conditions: [condition(0, 'notNull')] };
		const target = { ...table, kind: 'view' as const, name: 'a`"b', schema: 'x`"y' };
		const scope = { filter, metadata: { columns: [{ ...metadata.columns[1], ordinal: 0, name: 'select`"drop' }] } };
		assert.deepStrictEqual(filteredStatement(target, 'mysql', scope), { sql: 'SELECT * FROM `x``"y`.`a``"b` AS t WHERE t.`select``"drop` IS NOT NULL' });
		assert.deepStrictEqual(filteredStatement(target, 'postgresql', scope), { sql: 'SELECT * FROM "x`""y"."a`""b" AS t WHERE t."select`""drop" IS NOT NULL' });
		assert.deepStrictEqual(build({}), { sql: 'SELECT * FROM "a.b"."order" AS t ORDER BY t."id" ASC, t."part" ASC' });
	});

	test('counts matching view rows using the same bound predicates without sorting or paging', () => {
		const filter: INyalaTableFilter = {
			match: 'any', conditions: [condition(1, 'isNull'), condition(1, 'contains', '书%_!'), condition(0, 'gt', '5')],
			order: [{ column: 1, direction: 'desc' }]
		};
		for (const driver of ['sqlite', 'postgresql', 'mysql'] as const) {
			const target = { ...table, kind: 'view' as const, schema: driver === 'sqlite' ? undefined : 'a.b' };
			const statement = filteredStatement(target, driver, { metadata, filter }, 'count');
			const sql = driver === 'mysql'
				? 'SELECT COUNT(*) FROM `a.b`.`order` AS t WHERE t.`label` IS NULL OR t.`label` LIKE ? ESCAPE \'!\' OR t.`id` > ?'
				: driver === 'sqlite'
					? 'SELECT COUNT(*) FROM "order" AS t WHERE t."label" IS NULL OR t."label" LIKE ? ESCAPE \'!\' OR t."id" > ?'
					: 'SELECT COUNT(*) FROM "a.b"."order" AS t WHERE t."label" IS NULL OR t."label" LIKE $1 ESCAPE \'!\' OR t."id" > $2';
			assert.deepStrictEqual(statement, { sql, bindings: [{ type: 'text', value: '%书!%!_!!%' }, { type: 'integer', value: '5' }] });
			assert.throws(() => filteredStatement(target, driver, { metadata, filter: { ...filter, conditions: [condition(6, 'isNull')] } }, 'count'));
		}
		assert.deepStrictEqual(filteredStatement(table, 'postgresql', { metadata, filter: { ...filter, conditions: [] } }, 'count'),
			{ sql: 'SELECT COUNT(*) FROM "a.b"."order" AS t' });
	});

	test('uses a conservative operator set for booleans and unknown types', () => {
		assert.deepStrictEqual(filterOperators('tinyint(1)', 'mysql'), ['eq', 'ne', 'isNull', 'notNull']);
		assert.deepStrictEqual(filterOperators('blob', 'sqlite'), ['isNull', 'notNull']);
		assert.ok(filterOperators('varchar(80)', 'postgresql').includes('contains'));
		for (const item of [condition(2, 'lt', 'true'), condition(5, 'eq'), condition(0, 'contains', '2'), condition(2, 'eq', '0'), condition(1, 'notNull', 'x')]) {
			assert.throws(() => build({ conditions: [item] }));
		}
	});

	test('rejects malformed or unrepresentable values without leaking the input', () => {
		for (const item of [
			condition(0, 'eq', 'private-value'), condition(3, 'eq', '1e-999'), condition(1, 'eq', '\0'),
			condition(0, 'le', '9223372036854775808'), condition(1, 'eq', '名'.repeat(1366)),
			condition(1, 'contains', '!'.repeat(2048)), condition(1, 'contains'), condition(1, 'eq', '\ud800')
		]) {
			assert.throws(() => build({ conditions: [condition(0, 'notNull'), item] }), /^(?!.*private-value).*condition 2/i);
		}
		assert.strictEqual(build({ conditions: [condition(1, 'eq', 'a'.repeat(4096))] }).bindings?.[0].value.length, 4096);
	});

	test('rejects untrusted operators, ordinals, ordering, duplicates and excess conditions', () => {
		for (const column of [-1, 0.5, 6, NaN]) {
			assert.throws(() => build({ conditions: [condition(column, 'isNull')] }));
			assert.throws(() => build({ order: [{ column, direction: 'asc' }] }));
		}
		const asc = { column: 0, direction: 'asc' as const };
		assert.throws(() => build({ order: [asc, { column: 0, direction: 'desc' }] }));
		assert.throws(() => build({ order: [0, 1, 2, 3].map(column => ({ column, direction: 'asc' })) }));
		assert.throws(() => build({ conditions: Array(9).fill(condition(0, 'isNull')) }));
		assert.throws(() => build({ conditions: [condition(1, 'toString' as NyalaFilterOperator)] }));
		assert.throws(() => build({ order: [{ column: 1, direction: 'desc; SELECT 1' as 'desc' }] }));
		assert.throws(() => build({ match: 'all OR' as 'all' }));
	});

	test('fails closed on stale metadata or a missing network schema', () => {
		const filter = { ...empty, conditions: [condition(0, 'notNull')] };
		for (const columns of [[], metadata.columns.toReversed(), [{ ...metadata.columns[0], name: 'bad\0name' }], [metadata.columns[0], { ...metadata.columns[1], name: 'id' }]]) {
			assert.throws(() => filteredStatement(table, 'sqlite', { metadata: { columns }, filter }));
		}
		assert.throws(() => filteredStatement({ ...table, schema: undefined }, 'mysql', { metadata, filter }));
	});
});
