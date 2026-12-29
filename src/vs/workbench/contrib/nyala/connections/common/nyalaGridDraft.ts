/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../../nls.js';
import type { INyalaMetadataDescribeResult, INyalaMetadataDescribeResultColumnsItem, INyalaQueryExecuteParamsBindingsItem, NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { parseBinding } from '../../query/common/nyalaBindings.js';
import type { INyalaQueryResultsState } from '../../query/common/nyalaQueryResultsService.js';
import { cellText } from '../../query/common/nyalaResultsSelection.js';
import type { NyalaSqlDialect } from '../../query/common/nyalaSqlStatements.js';
import type { INyalaWriteStatement } from '../../query/common/nyalaWrites.js';
import { INyalaObjectLocation, qualifiedName, quoteIdentifier } from './nyalaCatalog.js';

type Binding = INyalaQueryExecuteParamsBindingsItem;
type Field = INyalaMetadataDescribeResultColumnsItem & { readonly type: Exclude<Binding['type'], 'null'> };
type Page = Pick<INyalaQueryResultsState, 'columns' | 'rows' | 'dialect' | 'rowOffset'>;
/** undefined omits the column on INSERT. It is distinct from both SQL NULL and empty text. */
type Value = string | null | undefined;
type Row = { readonly original?: readonly Value[]; readonly values: readonly Value[]; readonly deleted: boolean };

export interface INyalaRowChange {
	readonly number: number;
	readonly before?: readonly Value[];
	readonly after?: readonly Value[];
	readonly statement: INyalaWriteStatement;
}

const maxChanges = 100;
const encoder = new TextEncoder();

export function tableFieldType(native: string, dialect: NyalaSqlDialect): Field['type'] | undefined {
	const type = native.trim().toLowerCase();
	if (/^(?:text|tinytext|mediumtext|longtext|(?:varchar|character varying)(?:\(\d+\))?)$/.test(type)) {
		return 'text';
	}
	if (/^(?:bool|boolean)$/.test(type) || (dialect === 'mysql' && type === 'tinyint(1)')) {
		return 'boolean';
	}
	if (/^(?:int|integer|tinyint|smallint|mediumint|bigint|int2|int4|int8)(?:\(\d+\))?(?: unsigned)?$/.test(type)) {
		return 'integer';
	}
	if (/^(?:float|real|double|double precision)$/.test(type)) {
		return 'real';
	}
	return undefined;
}

function binding(field: Field, value: Value): Binding | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === null) {
		return field.nullable && !field.primaryKey ? { type: 'null', value: '' } : undefined;
	}
	const parsed = parseBinding(field.type === 'text' ? 'text:' + value : value);
	if (field.type === 'real' && parsed?.type === 'integer') {
		return { type: 'real', value };
	}
	return parsed?.type === field.type ? parsed : undefined;
}

function original(field: Field, cell: NyalaCell, dialect: NyalaSqlDialect): Value {
	if (cell.type === 'null') {
		return null;
	}
	if (cell.type === 'int64' && dialect === 'sqlite' && field.type === 'boolean') {
		return cell.text === '1' ? 'true' : cell.text === '0' ? 'false' : undefined;
	}
	if ((cell.type === 'string' && field.type === 'text') || (cell.type === 'bool' && field.type === 'boolean') ||
		(cell.type === 'int64' && field.type === 'integer') || (cell.type === 'float64' && field.type === 'real')) {
		return cellText(cell);
	}
	return undefined;
}

function changed(row: Row): boolean {
	const { original, deleted, values } = row;
	return !original || deleted || values.some((value, i) => value !== original[i]);
}

/** A bounded, session-local snapshot of the source page, independent of any sorting in the read-only grid. */
export class NyalaGridDraft {
	private readonly items: Row[] = [];
	private version = 0;

	private constructor(
		readonly location: INyalaObjectLocation,
		readonly columns: readonly Field[],
		readonly offset: number,
		private readonly dialect: NyalaSqlDialect,
	) { }

	static create(location: INyalaObjectLocation, metadata: INyalaMetadataDescribeResult, page: Page): NyalaGridDraft {
		const dialect = page.dialect ?? 'sqlite';
		const { columns } = metadata;
		if (location.kind !== 'table' || !columns.some(column => column.primaryKey)) {
			throw new Error(localize('nyala.edit.keyRequired', "Only tables with a primary key can be edited."));
		}
		// A full-row predicate plus a new value for each field must fit the 64 binding protocol limit.
		if (columns.length > 32 || page.rows.length > 100) {
			throw new Error(localize('nyala.edit.pageLimit', "Editing supports up to 32 columns and 100 source rows per page."));
		}
		if ((dialect !== 'sqlite' && !location.schema) || page.columns.length !== columns.length || new Set(columns.map(c => c.name)).size !== columns.length ||
			[location.name, location.schema, ...columns.map(c => c.name)].some(name => name !== undefined && (!name || /[\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)))) {
			throw new Error(localize('nyala.edit.schema', "This page cannot be matched safely to the table structure."));
		}
		const fields = columns.map((column, i): Field => {
			const type = tableFieldType(column.nativeType, dialect);
			if (!type || column.ordinal !== i || page.columns[i].ordinal !== i || page.columns[i].name !== column.name) {
				throw new Error(localize('nyala.edit.unsupported', "Column {0} has an unsupported type or no longer matches the table structure.", column.name));
			}
			return { ...column, type };
		});
		const draft = new NyalaGridDraft(location, fields, page.rowOffset, dialect);
		for (const cells of page.rows) {
			const values = fields.map((field, index) => {
				const value = cells[index] && original(field, cells[index], dialect);
				if (cells.length !== fields.length || !binding(field, value)) {
					throw new Error(localize('nyala.edit.unsafe', "Column {0} contains a value that cannot be matched safely.", field.name));
				}
				return value;
			});
			draft.items.push({ original: values, values, deleted: false });
		}
		return draft;
	}

	get rows(): readonly Row[] { return this.items; }
	get revision(): number { return this.version; }
	get count(): number { return this.items.filter(changed).length; }
	get canAdd(): boolean { return this.count < maxChanges; }

	isChanged(index: number): boolean {
		return changed(this.items[index]);
	}

	add(): number {
		this.checkLimit();
		this.items.push({ values: this.columns.map(() => undefined), deleted: false });
		this.version++;
		return this.items.length - 1;
	}

	set(index: number, column: number, value: Value): void {
		const row = this.items[index];
		const field = this.columns[column];
		if (row.deleted || (row.original && (field.primaryKey || value === undefined)) || (value === null && (field.primaryKey || !field.nullable))) {
			throw new Error(localize('nyala.edit.fixed', "This cell cannot be changed to that value."));
		}
		if (row.values[column] === value) {
			return;
		}
		if (!changed(row)) {
			this.checkLimit();
		}
		const values = row.values.slice();
		values[column] = value;
		this.items[index] = { ...row, values };
		this.version++;
	}

	remove(index: number): void {
		const row = this.items[index];
		if (!changed(row)) {
			this.checkLimit();
		}
		if (row.original) {
			this.items[index] = { ...row, deleted: true };
		} else {
			this.items.splice(index, 1);
		}
		this.version++;
	}

	undo(index: number): void {
		const row = this.items[index];
		if (row.original) {
			this.items[index] = { original: row.original, values: row.original, deleted: false };
		} else {
			this.items.splice(index, 1);
		}
		this.version++;
	}

	private checkLimit(): void {
		if (!this.canAdd) {
			throw new Error(localize('nyala.edit.limit', "A batch can change at most 100 rows."));
		}
	}

	preview(): readonly INyalaRowChange[] {
		const changes: INyalaRowChange[] = [];
		let bytes = 0;
		for (const [index, row] of this.items.entries()) {
			if (changed(row)) {
				const number = this.offset + index + 1;
				const statement = this.statement(row, number);
				bytes += encoder.encode(statement.sql).length;
				for (const parameter of statement.bindings ?? []) {
					bytes += encoder.encode(parameter.value).length;
				}
				if (bytes > 1024 * 1024) {
					throw new Error(localize('nyala.edit.size', "The batch exceeds 1 MiB. Reduce the number or size of changes."));
				}
				changes.push({ number, before: row.original, after: row.deleted ? undefined : row.values, statement });
			}
		}
		return changes;
	}

	private statement(row: Row, number: number): INyalaWriteStatement {
		const { dialect, location } = this;
		const table = qualifiedName(location.name, location.schema, dialect);
		const names = this.columns.map(column => quoteIdentifier(column.name, dialect));
		const bindings: Binding[] = [];
		const bind = (index: number, value: Value) => {
			const field = this.columns[index];
			const parameter = binding(field, value);
			if (!parameter) {
				throw new Error(localize('nyala.edit.invalid', "Row {0}, column {1} requires a valid {2} value of at most 4,096 UTF-8 bytes.", number, field.name, field.nativeType));
			}
			bindings.push(parameter);
			return dialect === 'postgresql' ? '$' + bindings.length : '?';
		};
		const edits = names.map((_, i) => i).filter(i => row.values[i] !== row.original?.[i]);
		let sql: string;
		if (!row.original) {
			if (!edits.length) {
				throw new Error(localize('nyala.edit.empty', "Enter a value for the new row {0} or undo that row.", number));
			}
			sql = `INSERT INTO ${table} (${edits.map(i => names[i]).join(', ')}) VALUES (${edits.map(i => bind(i, row.values[i])).join(', ')})`;
		} else {
			sql = row.deleted ? `DELETE FROM ${table}` : `UPDATE ${table} SET ${edits.map(i => names[i] + ' = ' + bind(i, row.values[i])).join(', ')}`;
			// Match the complete original row, including every primary key field. Text comparison
			// must detect even case-only changes on case-insensitive database defaults.
			const tests = row.original.map((value, i) => {
				const name = names[i];
				if (value === null) {
					return name + ' IS NULL';
				}
				const placeholder = bind(i, value);
				if (this.columns[i].type !== 'text') {
					return `${name} = ${placeholder}`;
				}
				switch (dialect) {
					case 'mysql': return `BINARY ${name} = BINARY ${placeholder}`;
					case 'postgresql': return `${name} COLLATE "C" = ${placeholder}`;
					case 'sqlite': return `${name} COLLATE BINARY = ${placeholder}`;
				}
			});
			sql += ' WHERE ' + tests.join(' AND ');
		}
		if (encoder.encode(sql).length > 16384) {
			throw new Error(localize('nyala.edit.sqlLimit', "The SQL for this row exceeds 16 KiB."));
		}
		return { sql, bindings, expectOne: true };
	}
}
