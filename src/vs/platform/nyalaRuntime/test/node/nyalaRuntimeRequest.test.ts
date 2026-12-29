/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../base/test/common/utils.js';
import { cancelParams, connectionParams, connectionTarget, describeParams, executeParams, executionRef, exportParams, fetchPageParams, listObjectsParams, MAX_SQL_BYTES, NyalaRequestError, resultRef, schemaChangeParams, sessionRef, transactionParams, writeApplyParams, writeBeginParams, writeSavepointParams } from '../../common/nyalaRuntimeRequest.js';

suite('Nyala runtime bridge parameters', () => {

	ensureNoDisposablesAreLeakedInTestSuite();

	test('MySQL connection profiles keep credentials out of storage and require an explicitly read-only endpoint', () => {
		const target = { driver: 'mysql', host: 'db.example', port: 3306, user: 'reader', database: '商城', sslMode: 'verify-full', readOnly: true };
		assert.deepStrictEqual(connectionTarget({ ...target, password: 'transient' }), target);
		assert.deepStrictEqual(connectionParams({ ...target, password: 'transient', extra: 'ignored' }), { ...target, password: 'transient' });
		assert.strictEqual(connectionTarget({ ...target, database: '数'.repeat(64), user: '用'.repeat(32) }).driver, 'mysql');
		for (const change of [
			{ host: 'mysql://db' }, { host: '/tmp/mysql.sock' }, { readOnly: false }, { readOnly: undefined },
			{ port: 0 }, { port: 65536 }, { port: 3.5 }, { sslMode: 'disable' }, { sslMode: 'preferred' },
			{ user: '' }, { user: 'x'.repeat(33) }, { user: 'a\0b' }, { database: 'x'.repeat(65) }, { database: 'a.b' },
			{ database: 'a/b' }, { database: 'a\\b' }, { database: 'name ' }, { database: 'x\u{10000}' }, { database: 'a\nb' },
			{ password: 'a\0b' }, { password: '密'.repeat(1366) }, { password: 7 },
		]) {
			assert.throws(() => connectionParams({ ...target, ...change }), NyalaRequestError);
		}
		for (const host of ['127.0.0.1', '::1']) {
			const local = { ...target, host, sslMode: 'disable' };
			assert.deepStrictEqual(connectionTarget(local), local);
		}
	});

	test('PostgreSQL profiles are read-only, structured and never retain a transport password', () => {
		const target = { driver: 'postgresql', host: 'db.example', port: 5432, user: 'reader', database: 'shop', sslMode: 'verify-full', readOnly: true };
		assert.deepStrictEqual(connectionTarget({ ...target, password: 'transient' }), target);
		assert.deepStrictEqual(connectionParams({ ...target, password: 'transient', extra: 'ignored' }), { ...target, password: 'transient' });
		assert.throws(() => connectionParams({ ...target, password: 'a'.repeat(4097) }), NyalaRequestError);
		assert.throws(() => connectionParams({ ...target, password: 12 }), NyalaRequestError);
		const schemas = { sessionId: 's_1', sessionGeneration: 1, limit: 10, kinds: ['schema'] };
		assert.deepStrictEqual(listObjectsParams(schemas), schemas);
		for (const change of [{ readOnly: false }, { sslMode: 'prefer' }, { sslMode: 'disable' }, { host: 'pg://host/db' }, { database: '' }, { port: 0 }, { port: 65536 }, { port: 1.5 }, { user: 'a\0b' }]) {
			assert.throws(() => connectionTarget({ ...target, ...change }), NyalaRequestError);
		}
		for (const host of ['127.0.0.1', '::1']) {
			const local = { ...target, host, sslMode: 'disable' };
			assert.deepStrictEqual(connectionTarget(local), local);
		}
	});

	test('connection targets accept absolute local paths only', () => {
		for (const path of ['/home/user/data.sqlite', 'C:\\data\\db.sqlite', 'C:/data/db.sqlite', '\\\\server\\share\\db.sqlite']) {
			const target = connectionTarget({ driver: 'sqlite', path, readOnly: true });
			assert.deepStrictEqual(target, { driver: 'sqlite', path, readOnly: true }, path);
		}
		for (const path of ['db.sqlite', './db.sqlite', '../db.sqlite', 'file:/tmp/db.sqlite', 'file:C:/db.sqlite?mode=rwc', ':memory:', '']) {
			assert.throws(() => connectionTarget({ driver: 'sqlite', path, readOnly: true }), NyalaRequestError, path);
		}
	});

	test('a connection target forwards only the fields the v1 methods declare', () => {
		const target = connectionTarget({ driver: 'sqlite', path: '/tmp/db.sqlite', readOnly: true, profileId: 'p_1', sessionId: 's_1' });
		assert.deepStrictEqual(target, { driver: 'sqlite', path: '/tmp/db.sqlite', readOnly: true });
		assert.throws(() => connectionTarget({ ...target, readOnly: false }), NyalaRequestError);
	});

	test('session references require a contract id and a positive generation', () => {
		assert.deepStrictEqual(sessionRef({ sessionId: 's_abc123', sessionGeneration: 2 }), { sessionId: 's_abc123', sessionGeneration: 2 });
		assert.throws(() => sessionRef({ sessionId: '', sessionGeneration: 1 }), NyalaRequestError);
		assert.throws(() => sessionRef({ sessionId: 's 1', sessionGeneration: 1 }), NyalaRequestError);
		assert.throws(() => sessionRef({ sessionId: 's_1', sessionGeneration: 0 }), NyalaRequestError);
		assert.throws(() => sessionRef({ sessionId: 's_1', sessionGeneration: 1.5 }), NyalaRequestError);
		assert.throws(() => sessionRef({ sessionId: 's_1', sessionGeneration: '1' }), NyalaRequestError);
	});

	test('listObjects bounds its limit, kinds and cursor', () => {
		assert.deepStrictEqual(
			listObjectsParams({ sessionId: 's_1', sessionGeneration: 1, kinds: ['table', 'view'], limit: 50, cursor: 'c_main_x' }),
			{ sessionId: 's_1', sessionGeneration: 1, kinds: ['table', 'view'], limit: 50, cursor: 'c_main_x' },
		);
		for (const params of [
			{ sessionId: 's_1', sessionGeneration: 1, limit: 0 },
			{ sessionId: 's_1', sessionGeneration: 1, limit: 1001 },
			{ sessionId: 's_1', sessionGeneration: 1, limit: '10' },
			{ sessionId: 's_1', sessionGeneration: 1, limit: 10, kinds: [] },
			{ sessionId: 's_1', sessionGeneration: 1, limit: 10, kinds: ['schema', 'table'] },
			{ sessionId: 's_1', sessionGeneration: 1, limit: 10, kinds: ['schema'], schema: 'public' },
			{ sessionId: 's_1', sessionGeneration: 1, limit: 10, kinds: ['function'] },
			{ sessionId: 's_1', sessionGeneration: 1, limit: 10, cursor: 5 },
			{ sessionId: 's_1', sessionGeneration: 1, limit: 10, schema: '' },
		]) {
			assert.throws(() => listObjectsParams(params), NyalaRequestError, JSON.stringify(params));
		}
	});

	test('catalog search and object details are explicitly bounded at the bridge', () => {
		const session = { sessionId: 's_1', sessionGeneration: 1 };
		const request = { ...session, limit: 20, filter: 'a_%' };
		assert.deepStrictEqual(listObjectsParams(request), request);
		assert.strictEqual(listObjectsParams({ ...request, filter: '\u{1f4d8}'.repeat(128) }).filter, '\u{1f4d8}'.repeat(128));
		for (const filter of ['', 1, '\0', 'x'.repeat(129), '\ud800', '\u{1f4d8}'.repeat(129)]) {
			assert.throws(() => listObjectsParams({ ...request, filter }), NyalaRequestError);
		}
		const describe = { ...session, object: { schema: 'main', name: 'x' }, details: true };
		assert.deepStrictEqual(describeParams(describe), describe);
		assert.throws(() => describeParams({ ...describe, details: 'true' }), NyalaRequestError);
	});

	test('describe requires an object name', () => {
		assert.deepStrictEqual(
			describeParams({ sessionId: 's_1', sessionGeneration: 1, object: { schema: 'main', name: 'customers' } }),
			{ sessionId: 's_1', sessionGeneration: 1, object: { schema: 'main', name: 'customers' } },
		);
		for (const object of [{}, { name: '' }, { name: 5 }, 'customers', null]) {
			assert.throws(() => describeParams({ sessionId: 's_1', sessionGeneration: 1, object }), NyalaRequestError, JSON.stringify(object));
		}
	});

	test('export binds one session, execution and result, without an output path', () => {
		const request = { sessionId: 's_1', sessionGeneration: 2, executionId: 'e_1', resultId: 'r_1', format: 'csv', cursor: null };
		assert.deepStrictEqual(exportParams(request), request);
		assert.strictEqual(exportParams({ ...request, format: 'json', cursor: 'next' }).cursor, 'next');
		for (const change of [{ sessionGeneration: 0 }, { resultId: '' }, { executionId: undefined }, { format: 'sql' }, { cursor: undefined }, { cursor: '' }, { cursor: 'x'.repeat(513) }, { path: '/tmp/out' }]) {
			assert.throws(() => exportParams({ ...request, ...change }), NyalaRequestError);
		}
	});

	test('transaction controls require a session, an owner and the expected transaction id only', () => {
		const begin = { sessionId: 's_1', sessionGeneration: 2, ownerId: 'tab_a' };
		const finish = { ...begin, transactionId: 'tx_1' };
		assert.deepStrictEqual(transactionParams(begin, 'begin'), begin);
		assert.deepStrictEqual(transactionParams(finish, 'finish'), finish);
		assert.throws(() => transactionParams(finish, 'begin'), NyalaRequestError);
		assert.throws(() => transactionParams(begin, 'finish'), NyalaRequestError);
		for (const change of [{ ownerId: undefined }, { sessionGeneration: 0 }, { transactionId: 'bad' }, { sql: 'COMMIT' }, { readOnly: false }]) {
			assert.throws(() => transactionParams({ ...finish, ...change }, 'finish'), NyalaRequestError);
		}
	});

	test('schema changes use closed per-operation inputs and detached structured values', () => {
		const owner = { sessionId: 's_1', sessionGeneration: 1, ownerId: 'tab_1' };
		const base = { ...owner, mode: 'preview', schema: 'main', table: 'authors' };
		const id = { name: 'id', type: 'integer', nullable: false, primaryKey: true };
		const text = { name: 'note', type: 'text', nullable: true, primaryKey: false, defaultValue: '' };
		const foreign = { name: 'fk_id', columns: ['id'], referenceTable: 'other', referenceColumns: ['id'] };
		const request = { ...base, operation: 'createTable', columns: [id, text], foreignKeys: [foreign] };
		const valid = schemaChangeParams(request);
		assert.deepStrictEqual(valid, request);
		assert.notStrictEqual(valid.columns?.[0], id);
		assert.notStrictEqual(valid.foreignKeys?.[0].columns, foreign.columns);
		for (const patch of [
			{ sql: 'arbitrary' }, { name: 'ignored' }, { transactionId: 'tx_1' }, { mode: 'apply' },
			{ mode: 'apply', environment: 'test', confirmed: true, expectedSql: '界'.repeat(5500) },
			{ environment: 'test' }, { confirmed: true }, { expectedSql: 'arbitrary' },
			{ table: 'bad.name' }, { table: '界'.repeat(22) }, { schema: '' }, { operation: 'constructor' },
			{ columns: [] }, { columns: Array(33).fill(id) }, { columns: [id, id] },
			{ columns: [{ ...id, nullable: true }] }, { columns: [{ ...text, type: 'text;select' }] },
			{ columns: [{ ...text, defaultValue: 'x'.repeat(257) }] }, { columns: [{ ...text, extra: 'x' }] },
			{ columns: [{ ...text, defaultValue: 'a\nb' }] }, { foreignKeys: Array(9).fill(foreign) },
			{ foreignKeys: [{ ...foreign, referenceColumns: ['id', 'name'] }] }, { foreignKeys: [{ ...foreign, extra: true }] }
		]) {
			assert.throws(() => schemaChangeParams({ ...request, ...patch }), NyalaRequestError);
		}
		for (const spec of [
			{ operation: 'renameTable', newName: 'writers' }, { operation: 'dropTable' },
			{ operation: 'renameColumn', name: 'note', newName: 'book' }, { operation: 'dropColumn', name: 'note' },
			{ operation: 'addColumn', columns: [text] }, { operation: 'changeColumn', name: 'note', columns: [text] },
			{ operation: 'createIndex', name: 'ix', keys: ['note'] }, { operation: 'createUnique', name: 'uq', keys: ['note'] },
			{ operation: 'dropIndex', name: 'ix' }, { operation: 'dropForeignKey', name: 'fk' },
			{ operation: 'addForeignKey', name: 'fk', keys: ['id'], referenceTable: 'other', referenceColumns: ['id'] },
			{ operation: 'createView', referenceTable: 'other', keys: ['id'] },
			{ operation: 'replaceView', referenceTable: 'other', keys: ['id'] }, { operation: 'dropView' }
		]) {
			const actual = { ...base, ...spec, mode: 'apply', confirmed: true, environment: 'test', expectedSql: 'DDL' };
			assert.deepStrictEqual(schemaChangeParams(actual), actual);
			assert.throws(() => schemaChangeParams({ ...actual, environment: 'production' }), NyalaRequestError);
			assert.throws(() => schemaChangeParams({ ...actual, confirmed: false }), NyalaRequestError);
		}
	});

	test('write controls reject production, ambiguous confirmation and caller-defined savepoint names', () => {
		const owner = { sessionId: 's_1', sessionGeneration: 1, ownerId: 'tab_1' };
		const tx = { ...owner, transactionId: 'tx_1' };
		const begin = { ...owner, environment: 'test', confirmed: true };
		assert.deepStrictEqual(writeBeginParams(begin), begin);
		for (const change of [{ confirmed: false }, { confirmed: 'true' }, { confirmed: undefined }, { environment: 'production' }, { target: 'test' }, { transactionId: 'tx_1' }]) {
			assert.throws(() => writeBeginParams({ ...begin, ...change }), NyalaRequestError);
		}
		assert.deepStrictEqual(transactionParams({ ...tx, confirmed: true }, 'commit'), { ...tx, confirmed: true });
		assert.throws(() => transactionParams({ ...tx, confirmed: false }, 'commit'), NyalaRequestError);
		assert.throws(() => transactionParams({ ...tx, confirmed: true }, 'finish'), NyalaRequestError);
		assert.throws(() => writeSavepointParams({ ...tx, action: 'commit' }), NyalaRequestError);
		assert.throws(() => writeSavepointParams({ ...tx, action: 'create', name: 's_1' }), NyalaRequestError);
	});

	test('write batches bound UTF-8 SQL, bindings and statement count without exposing values', () => {
		const tx = { sessionId: 's_1', sessionGeneration: 1, ownerId: 'tab_1', transactionId: 'tx_1' };
		const apply = (statements: object[]) => writeApplyParams({ ...tx, statements });
		const statement = { sql: 'DELETE FROM t WHERE x = ?', bindings: [{ type: 'text', value: 'private' }], expectOne: true };
		const many = Array(100).fill(statement);
		assert.deepStrictEqual(apply(many), { ...tx, statements: many });
		for (const statements of [
			[], [...many, statement], [{ sql: ' ' }], [{ sql: '界'.repeat(5462) }],
			Array(64).fill({ ...statement, sql: 'x'.repeat(16384) }), [{ ...statement, expectOne: 1 }],
			[{ ...statement, bindings: [] }], [{ ...statement, commit: true }],
			[{ ...statement, bindings: [{ type: 'null', value: 'private' }] }], [{ ...statement, sql: 'private\0' }]
		]) {
			assert.throws(() => apply(statements), error => error instanceof NyalaRequestError && !error.message.includes('private'));
		}
	});

	test('execution forwards both ownership ids or refuses to run', () => {
		const query = { sessionId: 's_1', sessionGeneration: 2, ownerId: 'tab_a', transactionId: 'tx_1', sql: 'SELECT 1', mode: 'statement', timeoutMs: 1000, maxInitialRows: 10 };
		assert.deepStrictEqual(executeParams(query), query);
		for (const change of [{ ownerId: undefined }, { transactionId: null }, { transactionId: 'bad' }, { mode: 'script' }, { mode: 'explain' }]) {
			assert.throws(() => executeParams({ ...query, ...change }), NyalaRequestError);
		}
	});

	test('execute requires a session, non-empty SQL, a declared mode and bounded limits', () => {
		assert.deepStrictEqual(
			executeParams({ sessionId: 's_1', sessionGeneration: 1, sql: 'SELECT 1;', mode: 'statement', timeoutMs: 5000, maxInitialRows: 200 }),
			{ sessionId: 's_1', sessionGeneration: 1, sql: 'SELECT 1;', mode: 'statement', timeoutMs: 5000, maxInitialRows: 200 },
		);
		for (const mode of ['statement', 'selection', 'script', 'explain'] as const) {
			assert.strictEqual(executeParams({ sessionId: 's_1', sessionGeneration: 1, sql: 'SELECT 1;', mode, timeoutMs: 1, maxInitialRows: 1 }).mode, mode);
		}
	});

	test('execute refuses anything the v1 schema would refuse, and never invents a default', () => {
		const base = { sessionId: 's_1', sessionGeneration: 1, sql: 'SELECT 1;', mode: 'statement', timeoutMs: 5000, maxInitialRows: 200 };
		for (const params of [
			{ ...base, sessionId: '' },
			{ ...base, sessionGeneration: 0 },
			{ ...base, sql: '' },
			{ ...base, sql: '   ' },
			{ ...base, sql: 'x'.repeat(MAX_SQL_BYTES + 1) },
			{ ...base, mode: 'single' },
			{ ...base, timeoutMs: 0 },
			{ ...base, timeoutMs: 600_001 },
			{ ...base, timeoutMs: 1.5 },
			{ ...base, maxInitialRows: 0 },
			{ ...base, maxInitialRows: 10_001 },
			{ sessionId: 's_1', sessionGeneration: 1, sql: 'SELECT 1;', mode: 'statement', timeoutMs: 5000 },
			{ sessionId: 's_1', sql: 'SELECT 1;', mode: 'statement', timeoutMs: 5000, maxInitialRows: 200 },
		]) {
			assert.throws(() => executeParams(params), NyalaRequestError, JSON.stringify(params).slice(0, 80));
		}
	});

	test('bindings are copied separately from SQL and malformed arguments are rejected', () => {
		const base = { sessionId: 's_1', sessionGeneration: 2, sql: 'SELECT ?', mode: 'statement', timeoutMs: 1000, maxInitialRows: 10 };
		const value = { type: 'text', value: 'x\'; DROP TABLE users; --' };
		const params = executeParams({ ...base, bindings: [value] });
		assert.deepStrictEqual(params, { ...base, bindings: [value] });
		assert.notStrictEqual(params.bindings?.[0], value);
		for (const bindings of [null, {}, [], [1], [{ ...value, extra: true }], [{ type: 'null', value: 'x' }], [{ type: 'bytes', value: 'x' }], [{ type: 'text', value: '猫'.repeat(1500) }], Array(65).fill(value)]) {
			assert.throws(() => executeParams({ ...base, bindings }), NyalaRequestError);
		}
		assert.throws(() => executeParams({ ...base, mode: 'script', bindings: [value] }), NyalaRequestError);
	});

	test('execute forwards only the declared fields and drops anything else the renderer sent', () => {
		const request = executeParams({ sessionId: 's_1', sessionGeneration: 2, sql: 'SELECT 1;', mode: 'script', timeoutMs: 1000, maxInitialRows: 10, runtimeGeneration: 9, readOnly: false, queryId: 'q_1' });
		assert.deepStrictEqual(request, { sessionId: 's_1', sessionGeneration: 2, sql: 'SELECT 1;', mode: 'script', timeoutMs: 1000, maxInitialRows: 10 });
	});

	test('cancel, getState, release and fetchPage each take one bounded identity', () => {
		assert.deepStrictEqual(cancelParams({ executionId: 'ex_1' }), { executionId: 'ex_1' });
		assert.deepStrictEqual(cancelParams({ executionId: 'ex_1', reason: 'user' }), { executionId: 'ex_1', reason: 'user' });
		assert.throws(() => cancelParams({ executionId: 'ex_1', reason: 'because' }), NyalaRequestError);
		assert.throws(() => cancelParams({ executionId: '' }), NyalaRequestError);

		assert.deepStrictEqual(executionRef({ executionId: 'ex_1' }), { executionId: 'ex_1' });
		assert.throws(() => executionRef({ executionId: 'ex 1' }), NyalaRequestError);

		assert.deepStrictEqual(resultRef({ resultId: 'rs_1' }), { resultId: 'rs_1' });
		assert.throws(() => resultRef({ resultId: '' }), NyalaRequestError);

		assert.deepStrictEqual(fetchPageParams({ resultId: 'rs_1', limit: 200, cursor: 'c_1' }), { resultId: 'rs_1', limit: 200, cursor: 'c_1' });
		assert.deepStrictEqual(fetchPageParams({ resultId: 'rs_1', limit: 1, cursor: null }), { resultId: 'rs_1', limit: 1, cursor: null });
		for (const params of [
			{ resultId: 'rs_1', limit: 0 },
			{ resultId: 'rs_1', limit: 1001 },
			{ resultId: 'rs_1', limit: 10, cursor: 'x'.repeat(513) },
			{ resultId: 'rs_1', limit: 10, cursor: 5 },
		]) {
			assert.throws(() => fetchPageParams(params), NyalaRequestError, JSON.stringify(params).slice(0, 60));
		}
	});
});
