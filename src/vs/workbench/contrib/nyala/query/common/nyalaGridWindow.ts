/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { decodeBase64, encodeHex, VSBuffer } from '../../../../../base/common/buffer.js';
import { createScanner, Node, parseTree, ParseError, SyntaxKind } from '../../../../../base/common/json.js';
import { format } from '../../../../../base/common/jsonFormatter.js';
import type { NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { MAX_SQL_BYTES } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeRequest.js';
import { quoteIdentifier } from '../../connections/common/nyalaCatalog.js';
import type { INyalaQueryResultsState } from './nyalaQueryResultsService.js';
import { cellText, INyalaGridSelection, isSelectionRetained } from './nyalaResultsSelection.js';
import type { NyalaSqlDialect } from './nyalaSqlStatements.js';

export interface INyalaGridSort {
	readonly ordinal: number;
	readonly direction: 'ascending' | 'descending';
}

export interface INyalaGridFilter {
	readonly operator: 'contains' | 'equals' | 'greater' | 'less' | 'null' | 'notNull';
	readonly value: string;
}

interface IGridOptions {
	readonly sort?: INyalaGridSort;
	readonly filters?: ReadonlyMap<number, INyalaGridFilter>;
	readonly pinned?: number;
	readonly hidden?: ReadonlySet<number>;
}

export type NyalaGridCopyFormat = 'sql' | 'json' | 'csv' | 'markdown';

const maxCharacters = 2 * 1024 * 1024;
const maxCells = 20000;
const numeric = /^(?<sign>[+-]?)(?<whole>\d+)(?:\.(?<fraction>\d+))?(?:[eE](?<exponent>[+-]?\d+))?$/;

function compareText(a: string, b: string): number {
	return a === b ? 0 : a < b ? -1 : 1;
}

/** Compare the exponent and significant digits without rounding int64 or decimal through a JS number. */
function decimal(text: string): { sign: number; exponent: number; digits: string } | undefined {
	const match = numeric.exec(text)?.groups;
	if (!match || !Number.isSafeInteger(Number(match.exponent ?? 0))) {
		return undefined;
	}
	const digits = match.whole + (match.fraction ?? '');
	const start = digits.search(/[1-9]/);
	if (start < 0) {
		return { sign: 0, exponent: 0, digits: '' };
	}
	let end = digits.length;
	while (digits[end - 1] === '0') {
		end--;
	}
	const exponent = match.whole.length - start + Number(match.exponent ?? 0);
	return Number.isSafeInteger(exponent) ? { sign: match.sign === '-' ? -1 : 1, exponent, digits: digits.slice(start, end) } : undefined;
}

function compareNumbers(a: string, b: string): number {
	const left = decimal(a);
	const right = decimal(b);
	if (!left || !right) {
		return left ? -1 : right ? 1 : compareText(a, b);
	}
	return left.sign - right.sign || left.sign * (left.exponent - right.exponent || compareText(left.digits, right.digits));
}

function isNumeric(cell: NyalaCell): boolean {
	return cell.type === 'int64' || cell.type === 'decimal' || cell.type === 'float64';
}

function compareCells(a: NyalaCell | undefined, b: NyalaCell | undefined): number {
	if (!a || a.type === 'null') {
		return !b || b.type === 'null' ? 0 : -1;
	}
	if (!b || b.type === 'null') {
		return 1;
	}
	if (isNumeric(a) !== isNumeric(b)) {
		return isNumeric(a) ? -1 : 1;
	}
	return isNumeric(a) ? compareNumbers(cellText(a), cellText(b)) : compareText(cellText(a), cellText(b));
}

function matches(cell: NyalaCell | undefined, filter: INyalaGridFilter): boolean {
	if (!cell) {
		return false;
	}
	if (filter.operator === 'null') {
		return cell.type === 'null';
	}
	if (cell.type === 'null') {
		return false;
	}
	if (filter.operator === 'notNull') {
		return true;
	}
	const text = cellText(cell);
	if (filter.operator === 'contains') {
		return text.toLowerCase().includes(filter.value.toLowerCase());
	}
	if (isNumeric(cell) && !numeric.test(filter.value)) {
		return false;
	}
	const order = isNumeric(cell) ? compareNumbers(text, filter.value) : compareText(text, filter.value);
	return filter.operator === 'equals' ? order === 0 : filter.operator === 'greater' ? order > 0 : order < 0;
}

/** Ordinals index the original row. Projections share row references and never touch the cursor or its cache. */
export function projectGridWindow(state: INyalaQueryResultsState, options: IGridOptions): { view: INyalaQueryResultsState; rowNumbers?: number[] } {
	const { sort, filters, pinned, hidden } = options;
	let columns = state.columns;
	if (hidden?.size || pinned !== undefined) {
		const visible = columns.filter(c => !hidden?.has(c.ordinal));
		const index = visible.findIndex(c => c.ordinal === pinned);
		if (index > 0) {
			visible.unshift(...visible.splice(index, 1));
		}
		if (visible.length) {
			columns = visible;
		}
	}
	if (!sort && !filters?.size) {
		return { view: columns === state.columns ? state : { ...state, columns } };
	}
	const active = [...(filters ?? [])];
	const rowNumbers: number[] = [];
	for (let i = 0; i < state.rows.length; i++) {
		const row = state.rows[i];
		if (active.every(([ordinal, filter]) => matches(row[ordinal], filter))) {
			rowNumbers.push(state.rowOffset + i);
		}
	}
	if (sort) {
		const direction = sort.direction === 'ascending' ? 1 : -1;
		rowNumbers.sort((a, b) => direction * compareCells(state.rows[a - state.rowOffset][sort.ordinal], state.rows[b - state.rowOffset][sort.ordinal]));
	}
	return {
		view: { ...state, columns, rows: rowNumbers.map(index => state.rows[index - state.rowOffset]), rowOffset: 0, rowCountEstimate: rowNumbers.length },
		rowNumbers,
	};
}

export function gridCellValue(cell: NyalaCell): string {
	return cell.type === 'bytes' ? cell.data : cellText(cell);
}

/** CSV mirrors the runtime exporter. Quoted strings with formula prefixes still need a guard. */
function csv(text: string): string {
	const guard = /^[\t\r\n]|^[\s\p{Cc}]*[=+@\uff1d\uff0b\uff0d\uff20-]/u.test(text) ? '\'' : '';
	return '"' + guard + text.replaceAll('"', '""') + '"';
}

function markdown(text: string): string {
	return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
		.replace(/[\\|*_[\]~`]/g, '\\$&').replace(/\r\n?|\n/g, '<br>');
}

function sqlLiteral(cell: NyalaCell, dialect: NyalaSqlDialect | undefined): string | undefined {
	if (cell.type === 'null' || cell.type === 'bool') {
		return cellText(cell).toUpperCase();
	}
	if (isNumeric(cell)) {
		const value = cellText(cell);
		return numeric.test(value) ? value : undefined;
	}
	if (cell.type === 'bytes') {
		if (!dialect) {
			return undefined;
		}
		try {
			const hex = encodeHex(decodeBase64(cell.data));
			return dialect === 'postgresql' ? `decode('${hex}', 'hex')` : `X'${hex}'`;
		} catch {
			return undefined;
		}
	}
	const text = cellText(cell);
	// No SQL mode assumptions for MySQL escaping. Encode non-portable strings directly from UTF-8.
	if (text.includes('\0') || text.includes('\\')) {
		if (!dialect || (dialect === 'postgresql' && text.includes('\0'))) {
			return undefined;
		}
		const hex = encodeHex(VSBuffer.fromString(text));
		if (dialect === 'postgresql') {
			return `convert_from(decode('${hex}', 'hex'), 'UTF8')`;
		}
		return dialect === 'mysql' ? `CONVERT(X'${hex}' USING utf8mb4)` : `CAST(X'${hex}' AS TEXT)`;
	}
	return '\'' + text.replaceAll('\'', '\'\'') + '\'';
}

function jsonKeys(names: readonly string[]): string[] {
	const used = new Set<string>();
	const counts = new Map<string, number>();
	return names.map(name => {
		let count = counts.get(name) ?? 1;
		let key = name;
		while (used.has(key)) {
			key = `${name} (${++count})`;
		}
		used.add(key);
		counts.set(name, count);
		return JSON.stringify(key) + ':';
	});
}

/** Only the selected display rectangle is serialised. Fail closed before touching the clipboard. */
export function gridSelectionText(state: INyalaQueryResultsState, selection: INyalaGridSelection, format: NyalaGridCopyFormat): string | undefined {
	if (!isSelectionRetained(state, selection)) {
		return undefined;
	}
	const { anchor, active } = selection;
	const first = Math.min(anchor.row, active.row) - state.rowOffset;
	const last = Math.max(anchor.row, active.row) - state.rowOffset;
	const columns = state.columns.slice(Math.min(anchor.column, active.column), Math.max(anchor.column, active.column) + 1);
	if (columns.length * (last - first + 1) > maxCells) {
		return undefined;
	}
	const names = columns.map(column => column.name);
	if (names.reduce((sum, name) => sum + name.length, 0) > maxCharacters) {
		return undefined;
	}
	const keys = format === 'json' ? jsonKeys(names) : [];
	// SQLite limits compound SELECT to 500 terms by default. VALUES has no such term limit.
	const sqliteValues = format === 'sql' && (state.dialect ?? 'sqlite') === 'sqlite' && first < last;
	const lines: string[] = [];
	if (format === 'csv') {
		lines.push(names.map(csv).join(','));
	} else if (format === 'markdown') {
		lines.push('| ' + names.map(markdown).join(' | ') + ' |', '| ' + names.map(() => '---').join(' | ') + ' |');
	}
	let size = 0;
	for (let i = first; i <= last; i++) {
		const values: string[] = [];
		for (const [j, column] of columns.entries()) {
			const cell = state.rows[i]?.[column.ordinal];
			if (!cell || gridCellValue(cell).length > maxCharacters - size) {
				return undefined;
			}
			let value: string;
			if (format === 'sql') {
				const literal = sqlLiteral(cell, state.dialect);
				if (literal === undefined || column.name.includes('\0')) {
					return undefined;
				}
				value = literal + (i === first && !sqliteValues ? ' AS ' + quoteIdentifier(column.name, state.dialect ?? 'sqlite') : '');
			} else if (format === 'csv') {
				const text = gridCellValue(cell);
				value = cell.type === 'null' ? '' : cell.type === 'bool' || (isNumeric(cell) && numeric.test(text)) ? text : csv(text);
			} else if (format === 'json') {
				const json = cell.type === 'null' ? null : cell.type === 'bool' || cell.type === 'float64' ? cell.value : gridCellValue(cell);
				value = keys[j] + JSON.stringify(json);
			} else {
				value = markdown(gridCellValue(cell));
			}
			size += value.length;
			if (size > maxCharacters) {
				return undefined;
			}
			values.push(value);
		}
		switch (format) {
			case 'json': lines.push('{' + values.join(',') + '}'); break;
			case 'sql': lines.push(sqliteValues ? '(' + values.join(', ') + ')' : 'SELECT ' + values.join(', ')); break;
			case 'csv': lines.push(values.join(',')); break;
			case 'markdown': lines.push('| ' + values.join(' | ') + ' |'); break;
		}
	}
	if (format === 'sql') {
		const text = sqliteValues
			? 'SELECT ' + names.map((name, index) => 'column' + (index + 1) + ' AS ' + quoteIdentifier(name, 'sqlite')).join(', ') + '\nFROM (VALUES\n' + lines.join(',\n') + ');'
			: lines.join('\nUNION ALL\n') + ';';
		return text.length <= MAX_SQL_BYTES && VSBuffer.fromString(text).byteLength <= MAX_SQL_BYTES ? text : undefined;
	}
	const text = format === 'json' ? '[' + lines.join(',') + ']' : lines.join(format === 'csv' ? '\r\n' : '\n');
	return text.length > maxCharacters ? undefined : text;
}

/** Bound the recursive parser and tree size first. Read scalar text directly from offsets, never a rounded JS number. */
export function gridJson(text: string): { root: Node; formatted: string } | undefined {
	if (text.length > 256 * 1024 || !/^\s*[\[{]/.test(text)) {
		return undefined;
	}
	const scanner = createScanner(text, true);
	let depth = 0;
	let count = 0;
	for (let kind = scanner.scan(); kind !== SyntaxKind.EOF; kind = scanner.scan()) {
		if (kind === SyntaxKind.OpenBraceToken || kind === SyntaxKind.OpenBracketToken) {
			depth++;
		} else if (kind === SyntaxKind.CloseBraceToken || kind === SyntaxKind.CloseBracketToken) {
			depth--;
		}
		if (++count > 4096 || depth > 40 || depth < 0) {
			return undefined;
		}
	}
	const errors: ParseError[] = [];
	const root = parseTree(text, errors, { allowTrailingComma: false, disallowComments: true });
	if (!root || errors.length) {
		return undefined;
	}
	let formatted = '';
	let offset = 0;
	for (const edit of format(text, undefined, { insertSpaces: true, tabSize: 2, eol: '\n' })) {
		formatted += text.slice(offset, edit.offset) + edit.content;
		offset = edit.offset + edit.length;
	}
	return { root, formatted: formatted + text.slice(offset) };
}
