/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { StringSHA1 } from '../../../../../base/common/hash.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { historySql, isHistorySql } from '../../query/common/nyalaHistorySql.js';

suite('Nyala history SQL', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const drivers = ['sqlite', 'postgresql', 'mysql'] as const;

	test('the fingerprint sees the normalized structure and never the values or comments', () => {
		const expected = 'SELECT id, name FROM shop.customers WHERE id = ? AND name = ?';
		const first = historySql('select id,name from shop.customers where id=123 and name=\'Ada\';', 'sqlite');
		assert.ok(first);
		assert.strictEqual(first.text, expected);
		assert.match(first.fingerprint, /^[a-f0-9]{40}$/);
		for (const driver of drivers) {
			assert.deepStrictEqual(historySql('/* sample */ SELECT id, \n name FROM shop.customers WHERE id = -9.3e-12 AND name = \'李\'\'明\' -- end', driver), first);
		}
		assert.notStrictEqual(historySql('SELECT id FROM suppliers', 'sqlite')?.fingerprint, first.fingerprint);
		assert.ok(isHistorySql(first.text, first.fingerprint));
	});

	test('SQLite hides blobs, identifier quotes, numeric formats and the full binding names', () => {
		const statement = 'SELECT X\'CAFE\', [private], `a``b`, "h""i", \'it\'\'s\', :private, @private, $private, ?42, 0xBEEF, .3, 1_234, true, null FROM logs';
		assert.strictEqual(historySql(statement, 'sqlite')?.text, 'SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM logs');
		assert.strictEqual(historySql('select \'a\\\' -- erased\r still erased\n FROM logs', 'sqlite')?.text, 'SELECT ? FROM logs');
	});

	test('PostgreSQL dollar tags, escape strings, nested comments and hash operators', () => {
		const statement = 'SELECT $隱$\'private $1$隱$, $$/*private*/$$, E\'it\\\'s\', U&\'private\', B\'0101\', $13::text, data #>> \'{private}\', 9 # 3 /*A/*B*/C*/ FROM logs';
		const result = historySql(statement, 'postgresql');
		assert.strictEqual(result?.text, 'SELECT ?, ?, ?, ?, ?, ?::text, data #>> ?, ? # ? FROM logs');
		assert.ok(result && isHistorySql(result.text, result.fingerprint));
	});

	test('MySQL respects escaped quotes, charset introducers, variables and hash comments', () => {
		const statement = 'SELECT _utf8mb4\'it\\\'s\', N\'private\', "a\\"b", `x``y`, 0b101, @private, @@session.private # secret \'\nFROM logs';
		assert.strictEqual(historySql(statement, 'mysql')?.text, 'SELECT ?, ?, ?, ?, ?, ?, ? FROM logs');
	});

	test('WITH and ordinary identifiers remain searchable while quoted names and JSON paths do not', () => {
		const result = historySql('WITH q AS (SELECT "private", info->>\'private\' FROM public.orders) SELECT q.id FROM q', 'postgresql');
		assert.strictEqual(result?.text, 'WITH q AS (SELECT ?, info ->> ? FROM public.orders) SELECT q.id FROM q');
		assert.ok(result && isHistorySql(result.text, result.fingerprint));
	});

	test('incomplete, ambiguous and dialect-specific syntax cannot leave fragments behind', () => {
		for (const sql of ['SELECT $tag$private', 'SELECT a$tag$private$tag$', 'SELECT \'x\\\'private\'', 'SELECT [private]', 'SELECT E\'private\\\'']) {
			assert.strictEqual(historySql(sql, 'postgresql'), undefined);
		}
		for (const sql of ['SELECT 1 /*!5000 private */', 'SELECT /*M!private*/ 1', 'SELECT /*+ hint */ 2', 'SELECT 1--private', 'SELECT 1 /* a /* b */ private */']) {
			assert.strictEqual(historySql(sql, 'mysql'), undefined);
		}
		for (const sql of ['SELECT 1 /* a /* b */ private */', 'SELECT $private::suffix(more)', 'SELECT [private', 'SELECT 1 # private']) {
			assert.strictEqual(historySql(sql, 'sqlite'), undefined);
		}
	});

	test('skip every part of scripts, credential commands, endpoints and ambiguous text', () => {
		for (const driver of drivers) {
			for (const sql of [
				'', ' -- empty', 'SELECT', '; SELECT 1', 'BEGIN', 'SET PASSWORD = private', 'CREATE ROLE agent PASSWORD private',
				'SELECT 1; SELECT private', 'SET secret = private; SELECT 1', 'SELECT 1; ALTER USER agent IDENTIFIED BY private',
				'WITH q AS (DELETE FROM users RETURNING *) SELECT * FROM q', 'SELECT password = plain_value', 'SELECT api_key, token FROM settings',
				'SELECT pg_catalog.set_config(\'private\', \'private\', TRUE)', 'SELECT user:private@localhost', 'SELECT alice@example.com',
				'SELECT postgresql://reader:private@localhost/shop', 'SELECT jdbc:mysql://localhost', 'SELECT bearer abcdef', 'SELECT sk-live-private',
				'SELECT basic YWJjOmRlZg==', 'SELECT jwt signed_value', 'SELECT oauth credential_value', 'SELECT github_pat_abcdef', 'SELECT AKIADEMO', 'SELECT eyJprivate.eyJsecret.signature', 'SELECT * FROM t WHERE pwd = private',
				'SELECT a\u202Ename', 'SELECT x\u0000private', 'SELECT 0xdeadbeefprivate', 'SELECT \'unfinished', 'SELECT /* unfinished', 'SELECT (1', 'SELECT 1 */ private'
			]) {
				assert.strictEqual(historySql(sql, driver), undefined, driver + ' ' + sql);
			}
		}
	});

	test('long input and output are dropped whole and cannot reveal a prefix', () => {
		assert.strictEqual(historySql('SELECT \'' + 'x'.repeat(70_000) + '\'', 'sqlite'), undefined);
		assert.strictEqual(historySql('SELECT ' + 'field, '.repeat(400) + 'tail', 'sqlite'), undefined);
		assert.strictEqual(historySql('SELECT ' + '('.repeat(50_000), 'sqlite'), undefined);
		assert.strictEqual(historySql('SELECT $' + 'a'.repeat(60_000) + '$', 'postgresql'), undefined);
	});

	test('compound binding names and unquoted connection fields are never treated as columns', () => {
		for (const sql of ['SELECT :p(raw_value)', 'SELECT @p(raw_value)', 'SELECT ?34raw_value', 'SELECT %(raw_value)s']) {
			assert.strictEqual(historySql(sql, 'sqlite'), undefined, sql);
		}
		assert.strictEqual(historySql('SELECT $1raw_value', 'postgresql'), undefined);
		for (const driver of drivers) {
			assert.strictEqual(historySql('SELECT host /* context */ = prod_db, user = alice', driver), undefined);
			assert.strictEqual(historySql('SELECT username = alice', driver), undefined);
			assert.strictEqual(historySql('SELECT \'quoted\'private', driver), undefined);
			assert.strictEqual(historySql('SELECT amount FROM payments WHERE amount >= -1.5', driver)?.text, 'SELECT amount FROM payments WHERE amount >= ?');
		}
	});

	test('the normalized text budget applies to the complete shape at the boundary', () => {
		const text = 'SELECT ' + 'id, '.repeat(510) + 'x';
		assert.strictEqual(text.length, 2048);
		const exact = historySql(text, 'sqlite');
		assert.ok(exact && isHistorySql(exact.text, exact.fingerprint));
		assert.strictEqual(historySql(text + 'x', 'sqlite'), undefined);
	});

	test('a matching checksum alone never restores SQL with raw values, comments or credentials', () => {
		const safe = historySql('SELECT price FROM orders WHERE amount > 30', 'mysql');
		assert.ok(safe);
		assert.ok(isHistorySql(safe.text, safe.fingerprint));
		assert.ok(!isHistorySql(safe.text, '0'.repeat(40)));
		assert.ok(!isHistorySql('SELECT ? FROM orders', safe.fingerprint));
		for (const text of [
			'SELECT \'raw\'', 'SELECT 123', 'SELECT "private"', 'SELECT :binding', 'SELECT id -- private', 'SELECT $$private$$',
			'SELECT password FROM accounts', 'SELECT  ? FROM t', 'SELECT ?; DROP TABLE t', 'SELECT ?\nFROM t', 'SELECT ? # private'
		]) {
			const hash = new StringSHA1();
			hash.update(text);
			assert.ok(!isHistorySql(text, hash.digest()), text);
		}
	});
});
