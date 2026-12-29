/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { INyalaMetadataDescribeResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaObjectLocation } from '../../connections/common/nyalaCatalog.js';
import { matchImportColumns, maxImportBytes, parseTableImport, prepareTableImport } from '../../connections/common/nyalaTableImport.js';

suite('Nyala table import', () => {
	ensureNoDisposablesAreLeakedInTestSuite();
	const location: INyalaObjectLocation = {
		handle: { profileId: 'p_1', sessionId: 's_1', sessionGeneration: 1, runtimeGeneration: 2 },
		name: 'items', kind: 'table', schema: 'sample'
	};
	const metadata: INyalaMetadataDescribeResult = {
		columns: [
			{ ordinal: 0, name: 'id', nativeType: 'BIGINT', nullable: false, primaryKey: true },
			{ ordinal: 1, name: 'title', nativeType: 'TEXT', nullable: false },
			{ ordinal: 2, name: 'note', nativeType: 'varchar(8)', nullable: true },
			{ ordinal: 3, name: 'status', nativeType: 'BOOLEAN', nullable: false, defaultValue: 'true' }
		]
	};
	const encoder = new TextEncoder();
	const csv = (value: string) => parseTableImport(encoder.encode(value), 'csv');
	const json = (value: string) => parseTableImport(encoder.encode(value), 'json');
	function rejection(run: () => void): string {
		try {
			run();
		} catch (error) {
			assert.ok(error instanceof Error && !(error instanceof RangeError));
			assert.ok(!error.message.includes('private'));
			return error.message;
		}
		return assert.fail('Expected import to be rejected');
	}

	const prepare = (value: string, mapping?: number[]) => {
		const source = csv(value);
		return prepareTableImport(location, metadata, 'postgresql', source, mapping ?? matchImportColumns(source, metadata));
	};

	test('reads UTF-8 BOM, preserves newlines and spaces and separates CSV NULL from empty and literal text', () => {
		assert.deepStrictEqual(csv('\ufeff"id","title","note"\r\n1," x,\r\n""y""",\r\n2, ,""\n3,null, NULL\r'), {
			columns: ['id', 'title', 'note'],
			rows: [['1', ' x,\r\n"y"', null], ['2', ' ', ''], ['3', 'null', ' NULL']]
		});
		assert.deepStrictEqual(csv('id\n\n""\n').rows, [[null], ['']]);
		assert.deepStrictEqual(csv('x,y\nend,').rows, [['end', null]]);
	});

	test('invalid CSV, broken UTF-8, hostile labels and row mismatches fail without echoing private cells', () => {
		for (const value of ['', 'name', 'name\n', 'x,x\na,b', 'x, \na,b', 'x,y\na', 'x\na,b', 'x\na"b', 'x\n"a"b', 'x\n"private', 'x\n\0', 'x\u202e\na', 'a'.repeat(257) + '\nx']) {
			rejection(() => csv(value));
		}
		assert.throws(() => parseTableImport(Uint8Array.of(120, 10, 255), 'csv'));
	});

	test('caps file, cell, row and column sizes before creating a draft', () => {
		assert.strictEqual(maxImportBytes, 1024 * 1024);
		assert.throws(() => parseTableImport(new Uint8Array(maxImportBytes + 1), 'json'), /1 MiB/);
		assert.strictEqual(csv('id\n' + '1\n'.repeat(100)).rows.length, 100);
		assert.throws(() => csv('id\n' + '1\n'.repeat(101)), /100/);
		assert.throws(() => csv('id\n' + '\u4e66'.repeat(1366)), /4,096/);
		assert.throws(() => csv(Array.from({ length: 33 }, (_, i) => 'n' + i).join(',') + '\n'), /32/);
		assert.throws(() => json(JSON.stringify(Array.from({ length: 101 }, () => ({ x: true })))), /100/);
	});

	test('keeps exact number lexemes, aligns reordered object properties and treats special keys as plain data', () => {
		assert.deepStrictEqual(json('\ufeff[{"id":9223372036854775807,"__proto__":null,"k":true},{"k":false,"__proto__":"","id":-3.140e9}]'), {
			columns: ['id', '__proto__', 'k'], rows: [['9223372036854775807', null, 'true'], ['-3.140e9', '', 'false']]
		});
	});

	test('rejects duplicate escaped keys, inconsistent rows, invalid JSON, nested data and unpaired surrogates', () => {
		for (const value of ['[]', '[{}]', '[{"id":1,"\\u0069d":2}]', '[{"id":1},{"x":2}]', '[{"x":1},null]', '[{"x":[1]}]', '[{"x":{}}]', '[{"x":1},]', '[{"x":/**/1}]', '[{"x":"\\ud800"}]', '[{"id":1}]\u00a0', '['.repeat(10000), '[{"x":private}]']) {
			rejection(() => json(value));
		}
	});

	test('reads typed Nyala JSON exports and refuses broken ordinal, missing, binary or modified cells', () => {
		const cell = { type: 'int64', text: '9223372036854775807' };
		const envelope = { columns: [{ name: 'id', ordinal: 0, nativeType: 'bigint' }], rows: [[cell], [{ type: 'null' }]] };
		assert.deepStrictEqual(json(JSON.stringify(envelope)), { columns: ['id'], rows: [['9223372036854775807'], [null]] });
		for (const invalid of [{ type: 'bytes', encoding: 'base64', data: 'YQ==' }, { type: 'string' }, { type: 'null', value: 'x' }, { ...cell, truncated: true }, { ...cell, text: '1.5' }, { type: 'bool', value: 'true' }, null]) {
			assert.throws(() => json(JSON.stringify({ ...envelope, rows: [[invalid]] })));
		}
		assert.throws(() => json(JSON.stringify({ ...envelope, columns: [{ ...envelope.columns[0], ordinal: 1 }] })));
		assert.throws(() => json(JSON.stringify({ ...envelope, rows: [[]] })));
	});

	test('matches by name, supports remapping and produces INSERT statements with omissions and typed bindings', () => {
		const value = 'book,id,note\nnull,1,\n"; DELETE",2,""';
		assert.deepStrictEqual(matchImportColumns(csv(value), metadata), [1, -1, 2, -1]);
		const draft = prepare(value, [1, 0, 2, -1]);
		assert.strictEqual(draft.count, 2);
		const [first, second] = draft.preview();
		assert.strictEqual(first.before, undefined);
		assert.deepStrictEqual(first.after, ['1', 'null', null, undefined]);
		assert.deepStrictEqual(first.statement, {
			sql: 'INSERT INTO "sample"."items" ("id", "title", "note") VALUES ($1, $2, $3)',
			bindings: [{ type: 'integer', value: '1' }, { type: 'text', value: 'null' }, { type: 'null', value: '' }],
			expectOne: true
		});
		assert.strictEqual(second.statement.sql, first.statement.sql);
		assert.deepStrictEqual(second.after, ['2', '; DELETE', '', undefined]);
	});

	test('uses dialect quoting and normalizes numeric booleans from SQLite exports', () => {
		const source = csv('title,status,id\ntrue,1,7\nnull,0,8');
		for (const dialect of ['sqlite', 'mysql'] as const) {
			const draft = prepareTableImport(dialect === 'sqlite' ? { ...location, schema: undefined } : location, metadata, dialect, source, matchImportColumns(source, metadata));
			const [first, second] = draft.preview();
			assert.ok(first.statement.sql.startsWith(dialect === 'sqlite' ? 'INSERT INTO "items"' : 'INSERT INTO `sample`'));
			assert.ok(first.statement.sql.endsWith('VALUES (?, ?, ?)'));
			assert.deepStrictEqual(first.statement.bindings?.slice(1), [{ type: 'text', value: 'true' }, { type: 'boolean', value: 'true' }]);
			assert.deepStrictEqual(second.statement.bindings?.at(-1), { type: 'boolean', value: 'false' });
		}
	});

	test('refuses incomplete, duplicate or invalid mappings, views, missing keys and stale metadata', () => {
		const value = 'id,title\n1,first';
		for (const mapping of [[-1, -1, -1, -1], [0, 0, -1, -1], [0, 1], [0, 1, 2, -1], [0, 1, -2, -1], [0, 1, 0.5, -1], [0, -1, -1, -1], [-1, 1, -1, -1]]) {
			assert.throws(() => prepare(value, mapping));
		}
		const source = csv(value);
		const plan = (target: INyalaObjectLocation, columns: INyalaMetadataDescribeResult['columns']) => prepareTableImport(target, { columns }, 'postgresql', source, [0, 1, -1, -1]);
		assert.throws(() => plan({ ...location, kind: 'view' }, metadata.columns));
		assert.throws(() => plan(location, metadata.columns.map(c => ({ ...c, primaryKey: false }))));
		assert.throws(() => plan(location, metadata.columns.toReversed()));
	});

	test('handles composite keys and refuses equivalent integer primary keys within one batch', () => {
		const columns = metadata.columns.map(c => ({ ...c, primaryKey: c.ordinal < 2 }));
		const check = (value: string) => {
			const source = csv('id,title\n' + value);
			return prepareTableImport(location, { columns }, 'postgresql', source, matchImportColumns(source, { columns }));
		};
		assert.strictEqual(check('1,A\n1,B').count, 2);
		assert.throws(() => check('0,A\n-0,A'), /row 2/i);
		assert.throws(() => check('1,A\n1,B\n1,A'), /row 3/i);
	});

	test('rejects invalid import plans even if a caller bypasses parsing', () => {
		const source = csv('id,title\n1,hello');
		const prepareRows = (rows: typeof source.rows) => prepareTableImport(location, metadata, 'postgresql', { ...source, rows }, [0, 1, -1, -1]);
		assert.throws(() => prepareRows([]));
		assert.throws(() => prepareRows([['1']]));
		assert.throws(() => prepareRows([['1', 'a', 'b']]));
	});

	test('validates every row before publishing any edits, detects repeated keys and never echoes cell values', () => {
		for (const row of ['private,x,ok,true', '9223372036854775808,x,ok,true', '2,,ok,true', '2,x,ok,private', '2,x,too-long-private,true', '1,private,ok,true']) {
			assert.ok(/row 2/i.test(rejection(() => prepare('id,title,note,status\n1,first,ok,true\n' + row))));
		}
	});
});
