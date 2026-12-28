/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { INyalaMetadataDescribeResultColumnsItem, NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaObjectLocation } from '../../connections/common/nyalaCatalog.js';
import { NyalaGridDraft } from '../../connections/common/nyalaGridDraft.js';
import { NyalaSqlDialect } from '../../query/common/nyalaSqlStatements.js';

suite('Nyala table drafts', () => {
	ensureNoDisposablesAreLeakedInTestSuite();
	const table: INyalaObjectLocation = {
		handle: { profileId: 'p_1', sessionId: 's_1', sessionGeneration: 1, runtimeGeneration: 2 },
		name: 'table"1', kind: 'table',
	};
	const columns: INyalaMetadataDescribeResultColumnsItem[] = [
		{ ordinal: 0, name: 'id', nativeType: 'INTEGER', nullable: false, primaryKey: true },
		{ ordinal: 1, name: 'name', nativeType: 'TEXT', nullable: false },
		{ ordinal: 2, name: 'note', nativeType: 'varchar(64)', nullable: true },
	];
	const row: NyalaCell[] = [{ type: 'int64', text: '9007199254740993' }, { type: 'string', value: 'before' }, { type: 'null' }];
	const draft = (dialect: NyalaSqlDialect = 'sqlite') => NyalaGridDraft.create(
		dialect === 'sqlite' ? table : { ...table, schema: 'sample', name: 'items' },
		{ columns }, { columns, rows: [row], rowOffset: 20, dialect });

	test('compares every original column, preserves int64 and binds text without SQL interpolation', () => {
		const model = draft();
		const text = 'x\' WHERE 1=1 --';
		model.set(0, 1, text);
		model.set(0, 2, '');
		const [change] = model.preview();
		assert.strictEqual(change.number, 21);
		assert.deepStrictEqual(change.before, ['9007199254740993', 'before', null]);
		assert.deepStrictEqual(change.after, ['9007199254740993', text, '']);
		assert.deepStrictEqual(change.statement, {
			sql: 'UPDATE "table""1" SET "name" = ?, "note" = ? WHERE "id" = ? AND "name" COLLATE BINARY = ? AND "note" IS NULL',
			bindings: [{ type: 'text', value: text }, { type: 'text', value: '' }, { type: 'integer', value: '9007199254740993' }, { type: 'text', value: 'before' }],
			expectOne: true,
		});
		model.set(0, 1, 'before');
		model.set(0, 2, null);
		assert.strictEqual(model.count, 0);
		assert.strictEqual(change.after?.[1], text, 'a previously reviewed snapshot cannot change');
	});

	test('uses PostgreSQL numbering per statement and distinguishes omitted columns, literal null and SQL NULL', () => {
		const model = draft('postgresql');
		model.set(0, 1, 'null');
		const inserted = model.add();
		model.set(inserted, 1, 'true');
		model.set(inserted, 2, null);
		const [update, insert] = model.preview();
		assert.strictEqual(update.statement.sql, 'UPDATE "sample"."items" SET "name" = $1 WHERE "id" = $2 AND "name" COLLATE "C" = $3 AND "note" IS NULL');
		assert.deepStrictEqual(update.statement.bindings?.[0], { type: 'text', value: 'null' });
		assert.strictEqual(insert.before, undefined);
		assert.deepStrictEqual(insert.after, [undefined, 'true', null]);
		assert.deepStrictEqual(insert.statement, {
			sql: 'INSERT INTO "sample"."items" ("name", "note") VALUES ($1, $2)',
			bindings: [{ type: 'text', value: 'true' }, { type: 'null', value: '' }],
			expectOne: true,
		});
		model.remove(inserted);
		assert.strictEqual(model.count, 1);
	});

	test('deletion uses the original values even after an edit and can be undone without a write', () => {
		const model = draft('mysql');
		model.set(0, 1, 'changed');
		model.remove(0);
		const [change] = model.preview();
		assert.strictEqual(change.after, undefined);
		assert.strictEqual(change.statement.sql, 'DELETE FROM `sample`.`items` WHERE `id` = ? AND BINARY `name` = BINARY ? AND `note` IS NULL');
		assert.strictEqual(change.statement.bindings?.[1].value, 'before');
		assert.throws(() => model.set(0, 1, 'blocked'));
		model.undo(0);
		assert.deepStrictEqual(model.preview(), []);
		assert.strictEqual(model.rows[0].values[1], 'before');
	});

	test('prevents updates to all parts of composite keys and refuses unmappable source values', () => {
		const fields = columns.map(column => ({ ...column, primaryKey: column.ordinal < 2 }));
		const model = NyalaGridDraft.create(table, { columns: fields }, { columns, rows: [row], rowOffset: 0 });
		assert.throws(() => model.set(0, 0, '3'));
		assert.throws(() => model.set(0, 1, 'blocked'));
		model.set(0, 2, 'changed');
		assert.ok(model.preview()[0].statement.sql.includes('WHERE "id" = ? AND "name" COLLATE BINARY = ?'));
		const refuse = (cells: NyalaCell[]) => assert.throws(() => NyalaGridDraft.create(table, { columns }, { columns, rows: [cells], rowOffset: 0 }));
		refuse([{ type: 'null' }, ...row.slice(1)]);
		refuse([row[0], { type: 'decimal', text: '4.0' }, row[2]]);
		refuse([row[0], { type: 'string', value: '表'.repeat(1400) }, row[2]]);
		refuse(row.slice(1));
	});

	test('fails closed for views, missing keys, stale structures, unsupported types, and oversized pages', () => {
		const page = { columns, rows: [row], rowOffset: 0 };
		assert.throws(() => NyalaGridDraft.create({ ...table, kind: 'view' }, { columns }, page));
		assert.throws(() => NyalaGridDraft.create({ ...table, kind: undefined }, { columns }, page));
		assert.throws(() => NyalaGridDraft.create({ ...table, name: 'table\\name' }, { columns }, page));
		assert.throws(() => NyalaGridDraft.create({ ...table, name: 'table\u202Ename' }, { columns }, page));
		assert.throws(() => NyalaGridDraft.create(table, { columns: columns.map(c => ({ ...c, primaryKey: false })) }, page));
		assert.throws(() => NyalaGridDraft.create(table, { columns }, { ...page, columns: columns.toReversed() }));
		assert.throws(() => NyalaGridDraft.create(table, { columns: columns.map(c => ({ ...c, nativeType: 'BLOB' })) }, { ...page, rows: [] }));
		assert.throws(() => NyalaGridDraft.create(table, { columns }, { ...page, rows: Array.from({ length: 101 }, () => row) }));
		assert.throws(() => NyalaGridDraft.create(table, { columns }, { ...page, dialect: 'postgresql' }));
	});

	test('limits batch size and rejects incomplete or invalid changes before asking for authorization', () => {
		const model = draft();
		assert.throws(() => model.set(0, 1, null));
		const i = model.add();
		assert.throws(() => model.preview());
		model.set(i, 0, '9223372036854775808');
		assert.throws(() => model.preview());
		model.set(i, 0, '2');
		model.set(i, 1, '表'.repeat(1400));
		assert.throws(() => model.preview());
		model.undo(i);
		for (let n = 0; n < 100; n++) {
			model.set(model.add(), 0, String(n));
		}
		assert.strictEqual(model.preview().length, 100);
		assert.throws(() => model.add());
		assert.throws(() => model.remove(0));
		assert.throws(() => model.set(0, 2, 'limit'));
		assert.strictEqual(model.rows.length, 101);
		model.undo(1);
		model.remove(0);
		assert.strictEqual(model.count, 100);
	});

	test('enforces the protocol byte limit across the complete batch, including original values', () => {
		const fields = [...columns, { ...columns[1], ordinal: 3, name: 'memo' }];
		const large: NyalaCell = { type: 'string', value: 'ü'.repeat(2048) };
		const rows = Array.from({ length: 90 }, (_, index): NyalaCell[] => [{ type: 'int64', text: String(index) }, large, large, large]);
		const model = NyalaGridDraft.create(table, { columns: fields }, { columns: fields, rows, rowOffset: 0 });
		for (let i = 0; i < rows.length; i++) {
			model.remove(i);
		}
		assert.throws(() => model.preview(), /1 MiB/);
		for (let i = 80; i < rows.length; i++) {
			model.undo(i);
		}
		assert.strictEqual(model.preview().length, 80);
	});
});
