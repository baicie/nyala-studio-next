/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../../nls.js';
import type { INyalaMetadataDescribeResult, INyalaQueryExecuteParamsBindingsItem } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { parseBinding } from '../../query/common/nyalaBindings.js';
import type { NyalaSqlDialect } from '../../query/common/nyalaSqlStatements.js';
import { INyalaObjectLocation, qualifiedName, quoteIdentifier } from './nyalaCatalog.js';
import { tableFieldType } from './nyalaGridDraft.js';

const comparisons = { eq: '=', ne: '<>', lt: '<', le: '<=', gt: '>', ge: '>=' };
export type NyalaFilterOperator = keyof typeof comparisons | 'contains' | 'isNull' | 'notNull';

/** Column references are zero-based ordinals in the original table description. */
export interface INyalaTableFilter {
	readonly match: 'all' | 'any';
	readonly conditions: readonly { readonly column: number; readonly operator: NyalaFilterOperator; readonly value: string }[];
	readonly order: readonly { readonly column: number; readonly direction: 'asc' | 'desc' }[];
}

export interface INyalaFilterScope {
	readonly metadata: INyalaMetadataDescribeResult;
	readonly filter: INyalaTableFilter;
}

const nullTests: readonly NyalaFilterOperator[] = ['isNull', 'notNull'];
const booleanTests: readonly NyalaFilterOperator[] = ['eq', 'ne', ...nullTests];
const numberTests: readonly NyalaFilterOperator[] = ['eq', 'ne', 'lt', 'le', 'gt', 'ge', ...nullTests];
const textTests: readonly NyalaFilterOperator[] = ['eq', 'ne', 'lt', 'le', 'gt', 'ge', 'contains', ...nullTests];

function filterType(nativeType: string, driver: NyalaSqlDialect) {
	return /^(?:char|character)(?:\(\d+\))?$/i.test(nativeType.trim()) ? 'text' : tableFieldType(nativeType, driver);
}

/** Unsupported column types still allow NULL checks without coercion. */
export function filterOperators(nativeType: string, driver: NyalaSqlDialect): readonly NyalaFilterOperator[] {
	switch (filterType(nativeType, driver)) {
		case 'text': return textTests;
		case 'boolean': return booleanTests;
		case 'integer':
		case 'real': return numberTests;
		default: return nullTests;
	}
}

function invalidCondition(index: number): Error {
	return new Error(localize('nyala.filter.invalidCondition', "Check condition {0}. Use a valid column, operator and value of at most 4,096 UTF-8 bytes after escaping.", index + 1));
}

function invalidOrder(): Error {
	return new Error(localize('nyala.filter.invalidOrder', "Choose up to three distinct columns and a direction for each sort."));
}

function validName(name: string): boolean {
	return !!name && name.length <= 8192 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(name);
}

/** Builds one bounded read-only statement. Only the page reader appends LIMIT and OFFSET. */
export function filteredStatement(table: INyalaObjectLocation, driver: NyalaSqlDialect, scope: INyalaFilterScope, projection: 'rows' | 'count' = 'rows'): { sql: string; bindings?: readonly INyalaQueryExecuteParamsBindingsItem[] } {
	const { filter, metadata: { columns } } = scope;
	if (!validName(table.name) || (table.schema === undefined ? driver !== 'sqlite' : !validName(table.schema)) ||
		!columns.length || columns.some((column, i) => column.ordinal !== i || !validName(column.name)) || new Set(columns.map(c => c.name)).size !== columns.length) {
		throw new Error(localize('nyala.filter.invalidColumns', "The filter cannot be matched to this object. Refresh its structure and try again."));
	}
	if ((filter.match !== 'all' && filter.match !== 'any') || filter.conditions.length > 8) {
		throw new Error(localize('nyala.filter.invalidMatch', "Choose up to eight conditions and match all or any of them."));
	}

	// Qualify even SQLite columns so a missing double-quoted name never falls back to a text literal.
	const reference = (index: number) => 't.' + quoteIdentifier(columns[index].name, driver);
	const bindings: INyalaQueryExecuteParamsBindingsItem[] = [];
	const predicates = filter.conditions.map(({ column, operator, value }, index) => {
		const field = columns[column];
		if (!Number.isInteger(column) || !field || !filterOperators(field.nativeType, driver).includes(operator) || typeof value !== 'string' || value.length > 4096) {
			throw invalidCondition(index);
		}
		const name = reference(column);
		if (operator === 'isNull' || operator === 'notNull') {
			if (value) {
				throw invalidCondition(index);
			}
			return name + (operator === 'isNull' ? ' IS NULL' : ' IS NOT NULL');
		}
		const type = filterType(field.nativeType, driver);
		// The explicit escape character makes backslashes ordinary and keeps the same pattern on all three engines.
		const literal = operator === 'contains' ? '%' + value.replace(/[!%_]/g, '!$&') + '%' : value;
		const parsed = parseBinding(type === 'text' ? 'text:' + literal : literal);
		if (!parsed || (operator === 'contains' && !value) || (parsed.type !== type && !(type === 'real' && parsed.type === 'integer'))) {
			throw invalidCondition(index);
		}
		bindings.push(type === 'real' ? { type, value } : parsed);
		const parameter = driver === 'postgresql' ? '$' + bindings.length : '?';
		return operator === 'contains' ? name + ' LIKE ' + parameter + ' ESCAPE \'!\'' : name + ' ' + comparisons[operator] + ' ' + parameter;
	});

	if (filter.order.length > 3) {
		throw invalidOrder();
	}
	const ordered = new Set<number>();
	const order = filter.order.map(({ column, direction }) => {
		if (!Number.isInteger(column) || !columns[column] || ordered.has(column) || (direction !== 'asc' && direction !== 'desc')) {
			throw invalidOrder();
		}
		ordered.add(column);
		return reference(column) + (direction === 'asc' ? ' ASC' : ' DESC');
	});
	for (const field of columns) {
		if (field.primaryKey && !ordered.has(field.ordinal)) {
			order.push(reference(field.ordinal) + ' ASC');
		}
	}
	const where = predicates.length ? ' WHERE ' + predicates.join(filter.match === 'all' ? ' AND ' : ' OR ') : '';
	const sorting = projection === 'rows' && order.length ? ' ORDER BY ' + order.join(', ') : '';
	const select = projection === 'count' ? 'SELECT COUNT(*) FROM ' : 'SELECT * FROM ';
	const sql = select + qualifiedName(table.name, table.schema, driver) + ' AS t' + where + sorting;
	return bindings.length ? { sql, bindings } : { sql };
}
