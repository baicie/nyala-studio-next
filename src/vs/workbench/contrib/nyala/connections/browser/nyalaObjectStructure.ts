/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, append } from '../../../../../base/browser/dom.js';
import { localize } from '../../../../../nls.js';
import { INyalaMetadataDescribeResult, INyalaMetadataDescribeResultDetails, INyalaMetadataDescribeResultDetailsConstraintsItem } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';

function numberText(digits: string): string {
	return /^\d{1,32}$/.test(digits) ? BigInt(digits).toLocaleString() : digits;
}

export function objectStatistics(metadata: INyalaMetadataDescribeResult): string {
	const details = metadata.details;
	const rows = details?.rowCount === undefined ? localize('nyala.object.unknownRows', "Row count unavailable")
		: details.estimated ? localize('nyala.object.estimate', "About {0} rows", numberText(details.rowCount))
			: localize('nyala.object.rows', "{0} rows", numberText(details.rowCount));
	const size = details?.sizeBytes === undefined ? localize('nyala.object.unknownSize', "Size unavailable")
		: localize('nyala.object.bytes', "{0} bytes", numberText(details.sizeBytes));
	return localize('nyala.object.statistics', "{0} columns · {1} · {2}", metadata.columns.length, rows, size);
}

/** Static, bounded schema text is selectable as a native table. Live row data uses the virtualized grid. */
function structureTable(parent: HTMLElement, title: string, labels: readonly string[]): HTMLElement {
	const table = append(parent, $('table', { 'aria-label': title }));
	const row = append(append(table, $('thead')), $('tr'));
	for (const label of labels) {
		append(row, $('th', { scope: 'col' })).textContent = label;
	}
	return append(table, $('tbody'));
}

function appendRow(parent: HTMLElement, fields: readonly (string | undefined)[]): HTMLElement {
	const row = append(parent, $('tr'));
	for (const value of fields) {
		const cell = append(row, $('td'));
		cell.textContent = value ?? '—';
		cell.classList.toggle('absent', value === undefined);
	}
	return row;
}

function yesNo(value: boolean): string {
	return value ? localize('nyala.object.yes', "Yes") : localize('nyala.object.no', "No");
}

export function renderColumns(parent: HTMLElement, metadata: INyalaMetadataDescribeResult, selected?: string): void {
	const body = structureTable(parent, localize('nyala.object.fields', "Table columns"), [
		localize('nyala.object.column', "Column"), localize('nyala.object.dataType', "Type"),
		localize('nyala.object.nullable', "Nullable"), localize('nyala.object.primary', "Primary Key"),
		localize('nyala.object.default', "Default"), localize('nyala.object.comment', "Comment"),
	]);
	let focused: HTMLElement | undefined;
	for (const column of metadata.columns) {
		const row = appendRow(body, [
			column.name, column.nativeType, yesNo(column.nullable),
			column.primaryKey ? localize('nyala.object.key', "Primary Key") : undefined,
			column.defaultValue, column.comment,
		]);
		if (selected === column.name) {
			focused = row;
			focused.classList.add('nyala-object-selected');
			focused.setAttribute('aria-current', 'true');
		}
	}
	if (focused) {
		focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
	}
}

function constraintType(kind: INyalaMetadataDescribeResultDetailsConstraintsItem['kind']): string {
	switch (kind) {
		case 'primary': return localize('nyala.object.primary', "Primary Key");
		case 'foreign': return localize('nyala.object.foreign', "Foreign Key");
		case 'unique': return localize('nyala.object.unique', "Unique");
		case 'check': return localize('nyala.object.check', "Check");
		case 'exclude': return localize('nyala.object.exclude', "Exclude");
	}
}

export function renderKeys(parent: HTMLElement, details: INyalaMetadataDescribeResultDetails | undefined): void {
	const name = localize('nyala.object.name', "Name");
	const definition = localize('nyala.object.definition', "Definition");
	const constraints = localize('nyala.object.constraints', "Keys and Constraints");
	append(parent, $('h3')).textContent = localize('nyala.object.constraintCount', "Keys and Constraints ({0})", details?.constraints.length ?? 0);
	if (details?.constraints.length) {
		const body = structureTable(parent, constraints, [name, localize('nyala.object.kind', "Type"), definition]);
		for (const key of details.constraints) {
			appendRow(body, [key.name, constraintType(key.kind), key.definition]);
		}
	} else {
		append(parent, $('p.nyala-object-hint')).textContent = localize('nyala.object.noConstraints', "No visible constraints.");
	}
	append(parent, $('h3')).textContent = localize('nyala.object.indexCount', "Indexes ({0})", details?.indexes.length ?? 0);
	if (details?.indexes.length) {
		const body = structureTable(parent, localize('nyala.object.indexes', "Indexes"), [name, localize('nyala.object.unique', "Unique"), definition]);
		for (const index of details.indexes) {
			appendRow(body, [index.name, yesNo(index.unique), index.definition]);
		}
	} else {
		append(parent, $('p.nyala-object-hint')).textContent = localize('nyala.object.noIndexes', "No visible indexes.");
	}
}
