/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaQueryResultsState } from './nyalaQueryResultsService.js';

/** Zero-based absolute result row and index into the displayed columns. */
export interface INyalaGridPosition {
	readonly row: number;
	readonly column: number;
}

export interface INyalaGridSelection {
	readonly anchor: INyalaGridPosition;
	readonly active: INyalaGridPosition;
}

/** Use the same display text for rendering and copying, including binary summaries. */
export function cellText(cell: NyalaCell): string {
	switch (cell.type) {
		case 'null': return 'NULL';
		case 'bool': return cell.value ? 'true' : 'false';
		case 'int64':
		case 'decimal': return cell.text;
		case 'float64': return String(cell.value);
		case 'string': return cell.value;
		case 'timestampTz':
		case 'date': return cell.iso;
		case 'bytes': return `<bytes:${cell.encoding}:${cell.data.length}>`;
	}
}

function isPositionRetained(state: INyalaQueryResultsState, position: INyalaGridPosition): boolean {
	const column = state.columns[position.column];
	return Number.isSafeInteger(position.row) && Number.isSafeInteger(position.column) &&
		!!column && state.rows[position.row - state.rowOffset]?.[column.ordinal] !== undefined;
}

/** The cache is contiguous, so eviction only requires checking the two endpoints. */
export function isSelectionRetained(state: INyalaQueryResultsState, selection: INyalaGridSelection): boolean {
	return isPositionRetained(state, selection.anchor) && isPositionRetained(state, selection.active);
}

function tsvField(text: string): string {
	return /[\t\r\n"]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

/** Copy only from this retained window. An empty string is a valid single-cell selection. */
export function selectionText(state: INyalaQueryResultsState, selection: INyalaGridSelection, withHeaders: boolean): string | undefined {
	if (!isSelectionRetained(state, selection)) {
		return undefined;
	}
	const { anchor, active } = selection;
	const firstRow = Math.min(anchor.row, active.row) - state.rowOffset;
	const lastRow = Math.max(anchor.row, active.row) - state.rowOffset;
	if (!withHeaders && firstRow === lastRow && anchor.column === active.column) {
		return cellText(state.rows[firstRow][state.columns[anchor.column].ordinal]);
	}

	const columns = state.columns.slice(Math.min(anchor.column, active.column), Math.max(anchor.column, active.column) + 1);
	const lines: string[] = [];
	if (withHeaders) {
		lines.push(columns.map(column => tsvField(column.name)).join('\t'));
	}
	for (let index = firstRow; index <= lastRow; index++) {
		const row = state.rows[index];
		const fields: string[] = [];
		for (const column of columns) {
			const cell = row?.[column.ordinal];
			if (!cell) {
				return undefined;
			}
			fields.push(tsvField(cellText(cell)));
		}
		lines.push(fields.join('\t'));
	}
	return lines.join('\n');
}
