/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { diagnoseNyalaSql, formatNyalaSql } from '../../query/common/nyalaSqlLanguage.js';
import { nyalaSqlCompletion } from '../../query/common/nyalaSqlCompletion.js';
import { nyalaLanguageLimit, scanNyalaSql } from '../../query/common/nyalaSqlTokens.js';
import type { NyalaSqlDialect } from '../../query/common/nyalaSqlStatements.js';

suite('Nyala local SQL language', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	test('formats clauses and nested scopes with editor indentation, preserving tokens and EOL', () => {
		const sql = 'WITH x AS (select   id,label FROM [items]) SELECT x.id,x.label FROM x LEFT OUTER JOIN b ON b.id=x.id WHERE b.id = ? ORDER BY x.id; SELECT 1';
		const formatted = formatNyalaSql(sql, 'sqlite', '  ', '\r\n');
		assert.strictEqual(formatted, [
			'WITH x AS (', '  select id, label', '  FROM [items]', ')', 'SELECT x.id, x.label', 'FROM x',
			'LEFT OUTER JOIN b ON b.id=x.id', 'WHERE b.id = ?', 'ORDER BY x.id;', 'SELECT 1'
		].join('\r\n'));
		assert.strictEqual(formatNyalaSql(formatted, 'sqlite', '  ', '\r\n'), formatted);
	});

	test('formatting and diagnostics protect dialect literals, parameters and comments', () => {
		const cases: [NyalaSqlDialect, string][] = [
			['sqlite', 'SELECT [from], \'a; b\', `f``x`, ? FROM x -- ; /*\nWHERE label = \'it\'\'s \''],
			['postgresql', 'SELECT E\'x\\\'y\', $q$((;select FROM $q$, $1::int, $2, \'a\'\n\'b\' /* outer /* ) ; */ block */ FROM s'],
			['mysql', 'SELECT `label``with\\quote`, \'a\\\'b\', ? # ignored )\nFROM t WHERE a--1 > 0 AND b = ?'],
		];
		for (const [dialect, sql] of cases) {
			const result = formatNyalaSql(sql, dialect, '\t', '\n');
			assert.ok(result, sql);
			assert.deepStrictEqual(scanNyalaSql(result, dialect)?.map(t => t.raw), scanNyalaSql(sql, dialect)?.map(t => t.raw));
			assert.strictEqual(formatNyalaSql(result, dialect, '\t', '\n'), result);
			assert.deepStrictEqual(diagnoseNyalaSql(sql, dialect), []);
		}
		assert.ok(formatNyalaSql(cases[1][1], 'postgresql', '\t', '\n')!.includes('\'a\'\n\'b\''));
	});

	test('protects SQLite named parameters, MySQL variables and SQLite carriage returns in comments', () => {
		const cases: [NyalaSqlDialect, string][] = [
			['sqlite', ':offset, @limit, $group::nested(key), ?1'],
			['mysql', '@limit, @@global.offset, @report.name, ?'],
		];
		for (const [dialect, variables] of cases) {
			assert.strictEqual(formatNyalaSql('SELECT ' + variables + ' FROM t', dialect, '  ', '\n'), 'SELECT ' + variables + '\nFROM t');
			assert.deepStrictEqual(diagnoseNyalaSql('SELECT ' + variables, dialect), []);
			assert.strictEqual(nyalaSqlCompletion('SELECT ' + variables, 9, dialect), undefined);
		}
		const sql = 'SELECT 1 -- comment\rFROM  hidden\nFROM t';
		assert.strictEqual(formatNyalaSql(sql, 'sqlite', '\t', '\n'), sql);
	});

	test('SQLite resolves ASCII case in visible scopes, preserving original names and quoted PostgreSQL distinctions', () => {
		const resolve = (sql: string, dialect: NyalaSqlDialect = 'sqlite') => nyalaSqlCompletion(sql.replace('|', ''), sql.indexOf('|'), dialect);
		assert.deepStrictEqual(resolve('WITH [Report] AS (SELECT 1 AS Col) SELECT * FROM |')?.ctes, ['Report']);
		assert.deepStrictEqual(resolve('WITH Report AS (SELECT 1 AS Col) SELECT r.| FROM report R')?.sources[0].projection?.names, ['Col']);
		assert.strictEqual(resolve('SELECT 1 FROM base X WHERE EXISTS (SELECT x.|)')?.sources[0].name, 'base');
		assert.strictEqual(resolve('SELECT t.| FROM (SELECT b.* FROM Base B) T')?.sources[0].projection?.stars[0].name, 'Base');
		assert.strictEqual(resolve('SELECT ä.| FROM test Ä')?.sources.length, 0);
		assert.strictEqual(resolve('SELECT x.| FROM base "X"', 'postgresql')?.sources.length, 0);
		assert.strictEqual(resolve('WITH "Report" AS (SELECT 1 AS col) SELECT r.| FROM report R', 'postgresql')?.sources[0].projection, undefined);
		assert.strictEqual(resolve('SELECT a.| FROM BaseName a', 'mysql')?.sources[0].name, 'BaseName');
	});

	test('selection boundaries cannot enter a quote, comment or identifier', () => {
		const sql = 'SELECT \'FROM  fake\' AS txt /* a   b */; SELECT  * FROM src';
		for (const start of [1, 10, 32]) {
			assert.strictEqual(formatNyalaSql(sql, 'sqlite', '\t', '\n', start), undefined);
		}
		const offset = sql.lastIndexOf('SELECT');
		assert.strictEqual(formatNyalaSql(sql, 'sqlite', '\t', '\n', offset), 'SELECT *\nFROM src');
		assert.strictEqual(formatNyalaSql(sql, 'sqlite', '\t', '\n', 0, 15), undefined);
		assert.strictEqual(formatNyalaSql('SELECT \'oops', 'sqlite', '\t', '\n'), undefined);
	});

	test('marks incomplete or invalid structures at the source token without sending text elsewhere', () => {
		for (const [sql, token] of [
			['SELECT FROM t', 'FROM'], ['SELECT 1, FROM t', 'FROM'], ['SELECT * FROM', 'FROM'], ['SELECT a WHERE', 'WHERE'],
			['SELECT 1 + ;', '+'], ['SELECT (1', '('], ['SELECT 1)', ')'], ['SELECT x,, y FROM t', ','], ['SELECT \'a', '\''],
			['SELECT 1 /*', '/*'], ['SELECT x FROM t LEFT JOIN ON x = y', 'ON']
		]) {
			const errors = diagnoseNyalaSql(sql, 'sqlite');
			assert.ok(errors.length && errors.length <= 3, sql);
			assert.strictEqual(sql.slice(errors[0].start, errors[0].end), token, sql);
		}
		assert.strictEqual(diagnoseNyalaSql('SELECT $x$ unterminated', 'postgresql')[0].start, 7);
		assert.strictEqual(diagnoseNyalaSql('SELECT FROM t', 'postgresql').length, 0);
		assert.strictEqual(diagnoseNyalaSql('SELECT 1; SELECT 2; -- comment', 'mysql').length, 0);
	});

	test('bounds work and suppresses completions in quoted identifiers and comments', () => {
		const large = 'x'.repeat(nyalaLanguageLimit + 1);
		assert.strictEqual(nyalaSqlCompletion(large, 1), undefined);
		assert.strictEqual(formatNyalaSql(large, 'sqlite', '\t', '\n'), undefined);
		assert.deepStrictEqual(diagnoseNyalaSql(large, 'sqlite'), []);
		assert.strictEqual(nyalaSqlCompletion('('.repeat(50) + 'SELECT t. FROM t', 59), undefined);
		assert.strictEqual(nyalaSqlCompletion('SELECT [foo] FROM x', 9), undefined);
		assert.strictEqual(nyalaSqlCompletion('SELECT 1 -- comment', 19), undefined);
		assert.ok(diagnoseNyalaSql(')'.repeat(1000), 'sqlite').length <= 64);
	});
});
