/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../../nls.js';
import { INyalaSchemaTarget, NyalaSchemaChange } from '../common/nyalaSchemaService.js';

type Column = NonNullable<NyalaSchemaChange['columns']>[number];
export type NyalaColumnDraft = { -readonly [K in keyof Column]: Column[K] };

export interface INyalaForeignKeyDraft {
	name: string;
	keys: string;
	referenceTable: string;
	referenceColumns: string;
}

export function newColumn(name = ''): NyalaColumnDraft {
	return { name, type: 'integer', primaryKey: false, nullable: true };
}

function identifier(name: string): string {
	if (!/^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) || new TextEncoder().encode(name).byteLength > 63) {
		throw new Error(localize('nyala.schema.invalidName', "Names must start with a letter or underscore. Use only letters, numbers and underscores, up to 63 UTF-8 bytes."));
	}
	return name;
}

function list(value: string): string[] {
	const parts = value.split(',').map(part => identifier(part.trim()));
	if (parts.length > 32 || new Set(parts.map(part => part.toLowerCase())).size !== parts.length) {
		throw new Error(localize('nyala.schema.invalidList', "Enter up to 32 distinct column names, separated by commas."));
	}
	return parts;
}

function column(value: NyalaColumnDraft): Column {
	const { name, type, nullable, primaryKey, defaultValue } = value;
	return { name: identifier(name), type, nullable, primaryKey, ...(defaultValue !== undefined ? { defaultValue } : {}) };
}

function foreignKey(value: INyalaForeignKeyDraft) {
	const columns = list(value.keys);
	const referenceColumns = list(value.referenceColumns);
	if (columns.length !== referenceColumns.length) {
		throw new Error(localize('nyala.schema.keyCount', "Match each local column with a referenced column in the same order."));
	}
	return { name: identifier(value.name), columns, referenceTable: identifier(value.referenceTable), referenceColumns };
}

/** A window-local form model. Only fields of the visible operation reach the runtime. */
export class NyalaSchemaDraft {
	operation: NyalaSchemaChange['operation'];
	schema: string;
	table: string;
	name: string;
	newName = '';
	keys: string;
	referenceTable: string;
	referenceColumns = '';
	readonly columns = [newColumn()];
	readonly addedColumn = newColumn();
	readonly changedColumn: NyalaColumnDraft;
	readonly foreignKeys: INyalaForeignKeyDraft[] = [];

	constructor(target: INyalaSchemaTarget) {
		const editView = target.driver === 'sqlite' ? 'dropView' : 'replaceView';
		this.operation = target.operation ?? (target.kind === 'view' ? editView : target.table ? 'addColumn' : 'createTable');
		this.schema = target.schema;
		this.table = target.table ?? '';
		this.name = target.name ?? target.column ?? '';
		this.keys = target.column ?? '';
		this.referenceTable = '';
		this.changedColumn = newColumn(target.column ?? target.name);
	}

	build(): NyalaSchemaChange {
		const change = { schema: identifier(this.schema), table: identifier(this.table), operation: this.operation };
		switch (this.operation) {
			case 'createTable':
				return { ...change, columns: this.columns.map(column), ...(this.foreignKeys.length ? { foreignKeys: this.foreignKeys.map(foreignKey) } : {}) };
			case 'renameTable':
				return { ...change, newName: identifier(this.newName) };
			case 'renameColumn':
				return { ...change, name: identifier(this.name), newName: identifier(this.newName) };
			case 'changeColumn':
				return { ...change, name: identifier(this.changedColumn.name), columns: [column(this.changedColumn)] };
			case 'addColumn':
				return { ...change, columns: [column(this.addedColumn)] };
			case 'createIndex':
			case 'createUnique':
				return { ...change, name: identifier(this.name), keys: list(this.keys) };
			case 'addForeignKey': {
				const { columns, ...reference } = foreignKey(this);
				return { ...change, ...reference, keys: columns };
			}
			case 'dropColumn':
			case 'dropForeignKey':
			case 'dropIndex':
				return { ...change, name: identifier(this.name) };
			case 'createView':
			case 'replaceView':
				return { ...change, keys: list(this.keys), referenceTable: identifier(this.referenceTable) };
			case 'dropView':
			case 'dropTable':
				return change;
		}
	}
}
