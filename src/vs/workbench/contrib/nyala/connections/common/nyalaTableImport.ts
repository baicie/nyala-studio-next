/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createScanner, Node, parseTree, ParseError, SyntaxKind } from '../../../../../base/common/json.js';
import { localize } from '../../../../../nls.js';
import type { INyalaMetadataDescribeResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { parseBinding } from '../../query/common/nyalaBindings.js';
import type { NyalaSqlDialect } from '../../query/common/nyalaSqlStatements.js';
import type { INyalaObjectLocation } from './nyalaCatalog.js';
import { NyalaGridDraft } from './nyalaGridDraft.js';

export const maxImportBytes = 1024 * 1024;
const maxRows = 100;
const maxColumns = 32;
const encoder = new TextEncoder();
type Value = string | null;

export interface INyalaTableImport {
	readonly columns: readonly string[];
	readonly rows: readonly (readonly Value[])[];
}

function limit(): Error {
	return new Error(localize('nyala.import.limits', "Import a header and 1 to 100 data rows with up to 32 columns. Split larger files before importing."));
}

function invalidRow(row: number): Error {
	return new Error(localize('nyala.import.width', "Row {0} must have the same columns as the first record.", row));
}

function invalidCell(row: number, column: number): Error {
	return new Error(localize('nyala.import.cell', "Row {0}, source column {1} has an invalid or unsupported value. Use complete scalar values of at most 4,096 UTF-8 bytes.", row, column));
}

function header(names: readonly Value[]): string[] {
	const seen = new Set<string>();
	return names.map((name, column) => {
		if (!name?.trim() || seen.has(name) || encoder.encode(name).length > 256 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)) {
			throw new Error(localize('nyala.import.header', "Check source column {0}. Use distinct, nonempty names up to 256 UTF-8 bytes without control characters.", column + 1));
		}
		seen.add(name);
		return name;
	});
}

/** Match the runtime's CSV export: an unquoted empty field means SQL NULL, while "" means empty text. */
function csvTable(text: string): INyalaTableImport {
	const records: Value[][] = [];
	let i = 0;
	while (i < text.length) {
		if (records.length > maxRows) {
			throw limit();
		}
		const row: Value[] = [];
		while (true) {
			if (row.length === maxColumns) {
				throw limit();
			}
			const badQuote = () => new Error(localize('nyala.import.quote', "Check the quotes in CSV record {0}, column {1}. The header is record 1.", records.length + 1, row.length + 1));
			if (text[i] === '"') {
				const start = ++i;
				while (true) {
					i = text.indexOf('"', i);
					if (i < 0) {
						throw badQuote();
					}
					if (text[i + 1] !== '"') {
						break;
					}
					i += 2;
				}
				if (i + 1 < text.length && !',\r\n'.includes(text[i + 1])) {
					throw badQuote();
				}
				row.push(text.slice(start, i++).replaceAll('""', '"'));
			} else {
				const start = i;
				while (i < text.length && !',\r\n'.includes(text[i])) {
					if (text[i++] === '"') {
						throw badQuote();
					}
				}
				row.push(text.slice(start, i) || null);
			}
			if (text[i] !== ',') {
				break;
			}
			i++;
		}
		records.push(row);
		if (text[i] === '\r') {
			i++;
		}
		if (text[i] === '\n') {
			i++;
		}
	}
	return { columns: header(records.shift() ?? []), rows: records };
}

function badJson(): Error {
	return new Error(localize('nyala.import.json', "Use a JSON array of flat objects with unique keys or a complete Nyala JSON export."));
}

/** Bound recursion and the number of nodes before parsing an untrusted file. */
function jsonRoot(text: string): Node {
	const scanner = createScanner(text);
	let depth = 0;
	let tokens = 0;
	for (let kind = scanner.scan(); kind !== SyntaxKind.EOF; kind = scanner.scan()) {
		if (kind === SyntaxKind.Trivia || kind === SyntaxKind.LineBreakTrivia) {
			if (/[^ \t\r\n]/.test(scanner.getTokenValue())) {
				throw badJson();
			}
			continue;
		}
		if (kind === SyntaxKind.OpenBraceToken || kind === SyntaxKind.OpenBracketToken) {
			depth++;
		} else if (kind === SyntaxKind.CloseBraceToken || kind === SyntaxKind.CloseBracketToken) {
			depth--;
		}
		// A typed export has a root object, rows array, row array and cell objects.
		if (depth > 4 || depth < 0 || ++tokens > 50000) {
			throw badJson();
		}
	}
	const errors: ParseError[] = [];
	const root = parseTree(text, errors, { allowTrailingComma: false, disallowComments: true });
	if (!root || errors.length) {
		throw badJson();
	}
	return root;
}

function array(node: Node | undefined, max: number): readonly Node[] {
	if (node?.type !== 'array') {
		throw badJson();
	}
	if (!node.children?.length || node.children.length > max) {
		throw limit();
	}
	return node.children;
}

function properties(node: Node): Map<string, Node> {
	if (node.type !== 'object' || !node.children?.length) {
		throw badJson();
	}
	if (node.children.length > maxColumns) {
		throw limit();
	}
	const fields = new Map<string, Node>();
	for (const property of node.children) {
		const [key, value] = property.children ?? [];
		if (key?.type !== 'string' || !value || fields.has(key.value)) {
			throw badJson();
		}
		fields.set(key.value, value);
	}
	return fields;
}

function jsonString(node: Node | undefined): string {
	if (node?.type !== 'string') {
		throw badJson();
	}
	return node.value;
}

/** Never round 64-bit JSON numbers through a JavaScript Number before binding. */
function scalar(text: string, node: Node, row: number, column: number): Value {
	switch (node.type) {
		case 'null': return null;
		case 'boolean':
		case 'number': return text.slice(node.offset, node.offset + node.length);
		case 'string': return node.value;
		default: throw invalidCell(row, column);
	}
}

function exportedCell(text: string, node: Node, row: number, column: number): Value {
	const fields = properties(node);
	const type = jsonString(fields.get('type'));
	if (type === 'null' && fields.size === 1) {
		return null;
	}
	const value = fields.get('value');
	if (fields.size === 2) {
		if (value && ((type === 'float64' && value.type === 'number' && Number.isFinite(value.value)) ||
			(type === 'string' && value.type === 'string') || (type === 'bool' && value.type === 'boolean'))) {
			return scalar(text, value, row, column);
		}
		if (type === 'date' || type === 'timestampTz') {
			return jsonString(fields.get('iso'));
		}
		if (type === 'int64' || type === 'decimal') {
			const number = jsonString(fields.get('text'));
			if (type === 'int64' ? parseBinding(number)?.type === 'integer' : /^-?\d+(?:\.\d+)?$/.test(number)) {
				return number;
			}
		}
	}
	throw invalidCell(row, column);
}

function jsonTable(text: string): INyalaTableImport {
	const root = jsonRoot(text);
	if (root.type === 'array') {
		const records = array(root, maxRows).map(properties);
		const columns = header(Array.from(records[0].keys()));
		const rows = records.map((record, i) => columns.map((name, j) => {
			const field = record.get(name);
			if (!field || record.size !== columns.length) {
				throw invalidRow(i + 1);
			}
			return scalar(text, field, i + 1, j + 1);
		}));
		return { columns, rows };
	}

	const data = properties(root);
	if (data.size !== 2) {
		throw badJson();
	}
	const columns = header(array(data.get('columns'), maxColumns).map((column, i) => {
		const fields = properties(column);
		const ordinal = fields.get('ordinal');
		if (fields.size !== 3 || fields.get('nativeType')?.type !== 'string' || ordinal?.type !== 'number' || text.slice(ordinal.offset, ordinal.offset + ordinal.length) !== String(i)) {
			throw badJson();
		}
		return jsonString(fields.get('name'));
	}));
	const rows = array(data.get('rows'), maxRows).map((record, i) =>
		array(record, maxColumns).map((cell, j) => exportedCell(text, cell, i + 1, j + 1)));
	return { columns, rows };
}

export function parseTableImport(bytes: Uint8Array, format: 'csv' | 'json'): INyalaTableImport {
	if (bytes.byteLength > maxImportBytes) {
		throw new Error(localize('nyala.import.bytes', "Import files must be 1 MiB or smaller."));
	}
	let text: string;
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		throw new Error(localize('nyala.import.utf8', "Save the file as UTF-8 and try again."));
	}
	const source = format === 'csv' ? csvTable(text) : jsonTable(text);
	validateRows(source);
	return source;
}

function validateRows(source: INyalaTableImport): void {
	if (!source.rows.length || !source.columns.length || source.rows.length > maxRows || source.columns.length > maxColumns) {
		throw limit();
	}
	for (const [i, row] of source.rows.entries()) {
		if (row.length !== source.columns.length) {
			throw invalidRow(i + 1);
		}
		for (const [j, value] of row.entries()) {
			if (value !== null && (typeof value !== 'string' || value.includes('\0') || /\p{Cs}/u.test(value) || encoder.encode(value).length > 4096)) {
				throw invalidCell(i + 1, j + 1);
			}
		}
	}
}

/** Target ordinal to source index. An explicit -1 omits a target from the INSERT. */
export function matchImportColumns(source: INyalaTableImport, metadata: INyalaMetadataDescribeResult): number[] {
	return metadata.columns.map(field => source.columns.indexOf(field.name));
}

function checkMapping(source: INyalaTableImport, metadata: INyalaMetadataDescribeResult, mapping: readonly number[]): void {
	const mapped = new Set<number>();
	const invalid = () => new Error(localize('nyala.import.mapping', "Map at least one source column. Each source column can be used only once."));
	if (mapping.length !== metadata.columns.length) {
		throw invalid();
	}
	for (const [i, column] of metadata.columns.entries()) {
		const index = mapping[i];
		if (index === -1) {
			if ((!column.nullable || column.primaryKey) && column.defaultValue === undefined) {
				throw new Error(localize('nyala.import.required', "Map column {0}. It does not allow NULL and has no declared default.", column.name));
			}
		} else if (!Number.isInteger(index) || index < 0 || index >= source.columns.length || mapped.has(index)) {
			throw invalid();
		} else {
			mapped.add(index);
		}
	}
	if (!mapped.size) {
		throw invalid();
	}
}

function fitsColumn(type: string, nativeType: string, value: string, dialect: NyalaSqlDialect): boolean {
	if (dialect === 'sqlite') {
		return true;
	}
	const width = /^(?:varchar|character varying)\((\d+)\)$/i.exec(nativeType);
	if (type === 'text' && width) {
		return Array.from(value).length <= Number(width[1]);
	}
	if (type !== 'integer') {
		return true;
	}
	if (parseBinding(value)?.type !== 'integer') {
		return false;
	}
	const bits = /^tinyint/i.test(nativeType) ? 8 : /^(smallint|int2)/i.test(nativeType) ? 16 :
		/^mediumint/i.test(nativeType) ? 24 : /^(bigint|int8)/i.test(nativeType) ? 64 : 32;
	const unsigned = / unsigned$/i.test(nativeType);
	const bound = 1n << BigInt(unsigned ? bits : bits - 1);
	return BigInt(value) >= (unsigned ? 0n : -bound) && BigInt(value) < bound;
}

/** Build a fresh insert-only draft. No rows become editable or executable until the complete batch validates. */
export function prepareTableImport(location: INyalaObjectLocation, metadata: INyalaMetadataDescribeResult, dialect: NyalaSqlDialect, source: INyalaTableImport, mapping: readonly number[]): NyalaGridDraft {
	validateRows(source);
	const draft = NyalaGridDraft.create(location, metadata, { columns: metadata.columns, rows: [], rowOffset: 0, dialect });
	checkMapping(source, metadata, mapping);
	for (const [i, row] of source.rows.entries()) {
		const index = draft.add();
		for (const field of draft.columns) {
			const column = mapping[field.ordinal];
			if (column === -1) {
				continue;
			}
			let value = row[column];
			if (value === null ? field.primaryKey || !field.nullable : !fitsColumn(field.type, field.nativeType.trim(), value, dialect)) {
				throw new Error(localize('nyala.import.invalid', "Row {0}, target column {1} requires a valid {2} value.", i + 1, field.name, field.nativeType));
			}
			if (value !== null && field.type === 'boolean') {
				value = value === '1' ? 'true' : value === '0' ? 'false' : value.toLowerCase();
			}
			draft.set(index, field.ordinal, value);
		}
	}
	draft.preview();
	checkKeys(draft);
	return draft;
}

/** Catch duplicates within this batch. Existing rows and collation-specific conflicts remain database checks. */
function checkKeys(draft: NyalaGridDraft): void {
	const keys = new Set<string>();
	const fields = draft.columns.filter(field => field.primaryKey);
	for (const [i, row] of draft.rows.entries()) {
		const parts = fields.map(field => {
			const value = row.values[field.ordinal];
			if (value === undefined || value === null) {
				return undefined;
			}
			if (field.type === 'real') {
				return String(Number(value));
			}
			return field.type === 'integer' && value === '-0' ? '0' : value;
		});
		if (parts.includes(undefined)) {
			continue;
		}
		const fingerprint = JSON.stringify(parts);
		if (keys.has(fingerprint)) {
			throw new Error(localize('nyala.import.duplicate', "Row {0} repeats a primary key from an earlier row.", i + 1));
		}
		keys.add(fingerprint);
	}
}
