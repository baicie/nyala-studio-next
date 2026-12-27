/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../../nls.js';
import { historySql } from './nyalaHistorySql.js';
import type { NyalaSqlDialect } from './nyalaSqlStatements.js';

export type NyalaPlanInput = string | readonly { readonly id: number; readonly parent: number; readonly detail: string }[];

export interface INyalaPlanTable {
	readonly name: string;
	readonly schema?: string;
	readonly columns: readonly { readonly name: string; readonly primaryKey?: boolean }[];
	readonly indexes: readonly string[];
}

export interface INyalaPlanAnalysis {
	readonly nodes: readonly string[];
	readonly findings: readonly string[];
	readonly limitations: readonly string[];
	readonly indexSql?: string;
	readonly metrics?: {
		readonly dialect: NyalaSqlDialect;
		readonly scans: number;
		readonly indexes: number;
		readonly sorts: number;
		readonly cost?: number;
	};
}

type PlanObject = Record<string, unknown>;
type Access = 'scan' | 'index' | 'indexScan';

interface IOperation {
	readonly operator: string;
	readonly parent?: number;
	readonly access?: Access;
	readonly sort?: boolean;
	readonly rows?: number;
	readonly cost?: number;
	readonly table?: string;
	readonly schema?: string;
	readonly key?: string;
	readonly alternateKeys?: boolean;
}

const maxNodes = 256;
const maxLength = 512 * 1024;
const pgOperators = new Set([
	'Limit', 'Result', 'Aggregate', 'Group', 'WindowAgg', 'ProjectSet', 'Append', 'Merge Append', 'Unique', 'Nested Loop',
	'Merge Join', 'Hash Join', 'Hash', 'Materialize', 'Gather', 'Gather Merge', 'Memoize', 'BitmapAnd', 'BitmapOr',
	'CTE Scan', 'Subquery Scan', 'Values Scan', 'Function Scan', 'Foreign Scan', 'Bitmap Heap Scan', 'Seq Scan',
	'Index Scan', 'Index Only Scan', 'Bitmap Index Scan', 'Sort', 'Incremental Sort', 'SetOp', 'Recursive Union'
]);
const mysqlOperators = new Set([
	'query_block', 'nested_loop', 'table', 'grouping_operation', 'ordering_operation', 'duplicates_removal', 'cost_info',
	'union_result', 'query_specifications', 'attached_subqueries', 'materialized_from_subquery', 'windowing', 'buffer_result'
]);
const mysqlAccess = new Set(['ALL', 'index', 'eq_ref', 'ref', 'ref_or_null', 'range', 'index_merge', 'const', 'system', 'fulltext', 'unique_subquery', 'index_subquery']);

function object(value: unknown): value is PlanObject {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function estimate(value: unknown): number | undefined {
	const n = typeof value === 'string' && /^\d{1,16}(?:\.\d{1,10})?$/.test(value) ? Number(value) : value;
	return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER ? n : undefined;
}

function name(value: unknown): string | undefined {
	return typeof value === 'string' && /^[a-z_][a-z0-9_]{0,62}$/i.test(value) ? value : undefined;
}

function accessOf(node: PlanObject): Access | undefined {
	switch (node['Node Type'] ?? node.access_type) {
		case 'Seq Scan': case 'ALL': return 'scan';
		case 'index': return 'indexScan';
		case 'Index Scan': case 'Index Only Scan': case 'Bitmap Index Scan': return 'index';
		default: return typeof node.key === 'string' ? 'index' : undefined;
	}
}

function sorts(node: PlanObject): boolean {
	return node['Node Type'] === 'Sort' || node['Node Type'] === 'Incremental Sort' || node.using_filesort === true;
}

function accessLabel(access: Access | undefined): string | undefined {
	switch (access) {
		case 'scan': return localize('nyala.analysis.scan', 'Full scan');
		case 'indexScan': return localize('nyala.analysis.fullIndex', 'Full index scan');
		case 'index': return localize('nyala.analysis.index', 'Index access');
		default: return undefined;
	}
}

/** Badges and evidence use the same classification. Never forward arbitrary operator text or expressions. */
export function planBadge(node: PlanObject): string | undefined {
	return accessLabel(accessOf(node)) ?? (sorts(node) ? localize('nyala.analysis.sort', 'Sort step') : undefined);
}

// Preserve the pre-order numbering of the static tree, including MySQL cost_info and loop operands.
function jsonOperations(json: string, mysql: boolean): IOperation[] | undefined {
	if (json.length > maxLength) {
		return undefined;
	}
	let root: unknown;
	try {
		root = JSON.parse(json);
	} catch {
		return undefined;
	}
	const operations: IOperation[] = [];
	let properties = 4000;
	function visit(node: unknown, key: string, depth: number, parent?: number): boolean {
		if (!object(node) || depth > 64 || operations.length >= maxNodes) {
			return false;
		}
		const id = operations.length + 1;
		if (!mysql) {
			const type = node['Node Type'];
			if (typeof type !== 'string') {
				return false;
			}
			operations.push({
				operator: pgOperators.has(type) ? type : localize('nyala.analysis.operator', 'Operator'), parent, access: accessOf(node), sort: sorts(node),
				table: name(node['Relation Name']), schema: typeof node.Schema === 'string' ? node.Schema : undefined,
				key: name(node['Index Name']), cost: estimate(node['Total Cost']), rows: estimate(node['Plan Rows'])
			});
			return node.Plans === undefined || (Array.isArray(node.Plans) && node.Plans.every(child => visit(child, '', depth + 1, id)));
		}
		const type = node.access_type;
		const cost = object(node.cost_info) ? estimate(node.cost_info.query_cost ?? node.cost_info.prefix_cost) : undefined;
		const label = mysqlOperators.has(key) ? key : localize('nyala.analysis.operator', 'Operator');
		operations.push({
			operator: typeof type === 'string' && mysqlAccess.has(type) ? label + ' ' + type : label,
			parent, access: accessOf(node), sort: sorts(node), cost, rows: estimate(node.rows_examined_per_scan),
			table: name(node.table_name), key: name(node.key), alternateKeys: Array.isArray(node.possible_keys) && node.possible_keys.length > 0
		});
		for (const [property, value] of Object.entries(node)) {
			if (--properties < 0) {
				return false;
			}
			if (object(value) && !visit(value, property, depth + 1, id)) {
				return false;
			}
			if (Array.isArray(value) && value.some(object) && !value.every(child => visit(child, property, depth + 1, id))) {
				return false;
			}
		}
		return true;
	}
	const plan = mysql ? object(root) && root.query_block : Array.isArray(root) && root.length === 1 && object(root[0]) && root[0].Plan;
	return object(plan) && Object.keys(plan).length && visit(plan, 'query_block', 0) ? operations : undefined;
}

function sqliteOperations(plan: Exclude<NyalaPlanInput, string>): IOperation[] | undefined {
	if (!plan.length || plan.length > maxNodes) {
		return undefined;
	}
	const positions = new Map<number, number>();
	const operations: IOperation[] = [];
	for (const { id, parent, detail } of plan) {
		if (!Number.isSafeInteger(id) || id <= 0 || positions.has(id) || (parent !== 0 && !positions.has(parent)) || detail.length > 2048) {
			return undefined;
		}
		positions.set(id, operations.length + 1);
		const ancestor = positions.get(parent);
		if (detail.startsWith('USE TEMP B-TREE FOR ')) {
			operations.push({ operator: 'TEMP B-TREE', parent: ancestor, sort: true });
			continue;
		}
		const match = /^(?<op>SCAN|SEARCH) (?:TABLE )?(?<table>[a-z_][a-z0-9_]*)(?: USING (?<path>[^()]+?)(?: \(.*\))?)?$/i.exec(detail)?.groups;
		if (!match) {
			operations.push({ operator: localize('nyala.analysis.operator', 'Operator'), parent: ancestor });
			continue;
		}
		const path = match.path;
		const key = path && /^(?:COVERING )?INDEX (?<key>[\w]+)$/.exec(path)?.groups?.key;
		operations.push({
			operator: match.op.toUpperCase(), parent: ancestor, table: name(match.table), key: name(key),
			access: match.op.toUpperCase() === 'SEARCH' ? 'index' : path ? 'indexScan' : 'scan'
		});
	}
	return operations;
}

/** Only emit identifiers from the approved metadata, never from an expression or a plan label. */
function approved(value: string | undefined, dialect: NyalaSqlDialect): value is string {
	return !!name(value) && !!historySql('SELECT ' + value, dialect);
}

function knownIndex(table: INyalaPlanTable, key: string): boolean {
	const plain = key.toLowerCase();
	const qualified = table.name.toLowerCase() + '.' + plain;
	return table.indexes.some(index => index.toLowerCase() === plain || index.toLowerCase() === qualified);
}

const reference = /^(?:(?<owner>[a-z_]\w*)\.)?(?<field>[a-z_]\w*)$/i;

/** Only a single, unambiguous FROM can supply a schema omitted by EXPLAIN. */
function selectSource(dialect: NyalaSqlDialect, sql: string) {
	const text = historySql(sql, dialect)?.text;
	if (!text || text !== sql) {
		return undefined;
	}
	const words = text.split(' ');
	let next = words.indexOf('FROM');
	if (words[0] !== 'SELECT' || next < 2 || words.lastIndexOf('SELECT') !== 0 || words.lastIndexOf('FROM') !== next) {
		return undefined;
	}
	const projection = words.slice(1, next).join(' ');
	const fold = (id: string | undefined) => dialect === 'postgresql' ? id?.toLowerCase() : id;
	const relation = reference.exec(words[++next] ?? '')?.groups;
	if (!relation) {
		return undefined;
	}
	next++;
	const clauses = ['WHERE', 'ORDER', 'LIMIT'];
	let owner = fold(relation.field);
	if (next < words.length && !clauses.includes(words[next])) {
		if (words[next] === 'AS') {
			next++;
		}
		const alias = name(fold(words[next++]));
		if (!alias || (next < words.length && !clauses.includes(words[next]))) {
			return undefined;
		}
		owner = alias;
	}
	return { words, next, projection, fold, owner, table: fold(relation.field), schema: fold(relation.owner) };
}

/** A scan alone cannot establish a missing index. Reject functions on keys and disjunctions. */
function indexCandidate(dialect: NyalaSqlDialect, source: NonNullable<ReturnType<typeof selectSource>>, table: INyalaPlanTable, scan: IOperation, sorted: boolean): { sql: string; keys: string } | undefined {
	if (!approved(table.name, dialect) || (table.schema !== undefined && !approved(table.schema, dialect)) || scan.key || scan.alternateKeys || source.table !== table.name || (source.schema && source.schema !== table.schema)) {
		return undefined;
	}
	const { words, projection, fold, owner } = source;
	let next = source.next;
	if (scan.table !== table.name && !(dialect !== 'postgresql' && scan.table === owner)) {
		return undefined;
	}

	const columns: string[] = [];
	function addKey(): boolean {
		const part = reference.exec(words[next++] ?? '')?.groups;
		const field = fold(part?.field);
		if (!field || (part?.owner && fold(part.owner) !== owner) || columns.includes(field) || columns.length >= 3) {
			return false;
		}
		const column = table.columns.find(item => item.name === field);
		if (!column || column.primaryKey || !approved(column.name, dialect)) {
			return false;
		}
		columns.push(column.name);
		return true;
	}
	if (words[next] === 'WHERE') {
		do {
			next++;
			if (!addKey() || words[next++] !== '=' || words[next++] !== '?') {
				return undefined;
			}
		} while (words[next] === 'AND');
	}
	if (words[next] === 'ORDER' && words[next + 1] === 'BY') {
		next += 2;
		// A projection alias can hide the real sort expression.
		if (!sorted || !projection.split(', ').every(value => value === '*' || reference.test(value)) || !addKey()) {
			return undefined;
		}
		if (words[next] === 'DESC' || words[next] === 'ASC') {
			next++;
		}
	}
	if (words[next] === 'LIMIT' && words[next + 1] === '?') {
		next += 2;
	}
	if (next !== words.length || !columns.length) {
		return undefined;
	}

	const index = 'idx_' + table.name + '_' + columns.join('_');
	if (!approved(index, dialect) || knownIndex(table, index)) {
		return undefined;
	}
	const delimiter = dialect === 'mysql' ? '`' : '"';
	const quote = (id: string) => delimiter + id + delimiter;
	const prefix = table.schema ? quote(table.schema) + '.' : '';
	// SQLite qualifies the index, not the table. A single trailing sort key can be scanned in reverse.
	const indexName = (dialect === 'sqlite' ? prefix : '') + quote(index);
	const target = (dialect === 'sqlite' ? '' : prefix) + quote(table.name);
	return { sql: 'CREATE INDEX ' + indexName + ' ON ' + target + ' (' + columns.map(quote).join(', ') + ');', keys: columns.join(', ') };
}

export function analyzePlan(dialect: NyalaSqlDialect, plan: NyalaPlanInput, redactedSql: string | undefined, table?: INyalaPlanTable): INyalaPlanAnalysis {
	const operations = typeof plan === 'string'
		? dialect !== 'sqlite' && jsonOperations(plan, dialect === 'mysql')
		: dialect === 'sqlite' && sqliteOperations(plan);
	if (!operations) {
		return { nodes: [], findings: [], limitations: [localize('nyala.analysis.invalid', 'Cannot analyze this plan. Check its format and size (up to 256 nodes).')] };
	}

	const findings: string[] = [];
	const limitations = [localize('nyala.analysis.static', 'Static plan only. Estimates do not measure elapsed time or actual row counts.')];
	const scans = operations.filter(op => op.access === 'scan');
	const indexes = operations.filter(op => op.access === 'index' || op.access === 'indexScan');
	const sorted = operations.filter(op => op.sort);
	const source = table && redactedSql ? selectSource(dialect, redactedSql) : undefined;
	// PostgreSQL resolves unqualified names via search_path. Picking a table does not establish
	// which schema was scanned. Only infer it from SQL for a single relation in the plan.
	const singleRelation = operations.filter(op => op.table).length === 1;
	const matchesSchema = (op: IOperation) => dialect !== 'postgresql' || (
		!!table?.schema && op.table === table.name &&
		(!source?.schema || source.schema === table.schema) &&
		(op.schema !== undefined ? op.schema === table.schema : singleRelation && source?.table === table.name && source.schema === table.schema)
	);
	if (dialect === 'postgresql' && table && (!operations.some(matchesSchema) || operations.some(op => op.table === table.name && !matchesSchema(op)))) {
		limitations.push(localize('nyala.analysis.schema', 'The selected schema could not be confirmed for every matching plan relation. Verify the schema before applying table-specific advice.'));
	}
	const id = (op: IOperation) => 'P' + (operations.indexOf(op) + 1);
	const nodes = operations.map((op, i) => {
		const parts = ['P' + (i + 1) + (op.parent ? ' ← P' + op.parent : ''), op.operator];
		const label = accessLabel(op.access);
		if (label) {
			parts.push(label);
		}
		if (op.sort && dialect === 'mysql') {
			parts.push('using_filesort');
		}
		if (table && op.table === table.name && matchesSchema(op) && approved(op.table, dialect)) {
			parts.push(op.table);
		}
		// A PostgreSQL bitmap index belongs to the enclosing heap scan.
		let relation = op;
		while (relation.parent && !relation.table && !relation.schema && ['Bitmap Index Scan', 'BitmapAnd', 'BitmapOr'].includes(relation.operator)) {
			relation = operations[relation.parent - 1];
		}
		if (table && matchesSchema(relation) && approved(op.key, dialect) && knownIndex(table, op.key)) {
			parts.push(op.key);
		}
		if (op.rows !== undefined) {
			parts.push(dialect === 'mysql'
				? localize('nyala.analysis.examined', 'Est. rows examined/scan {0}', op.rows)
				: localize('nyala.analysis.output', 'Est. output rows {0}', op.rows));
		}
		if (op.cost !== undefined) {
			parts.push(localize('nyala.analysis.cost', 'Est. cost {0}', op.cost));
		}
		return parts.join(' · ');
	});

	let indexSql: string | undefined;
	if (scans.length) {
		const scan = scans[0];
		findings.push(localize('nyala.analysis.scanAdvice', '{0} scans a table. If few rows are needed, check filter selectivity and avoid functions on indexed filter columns. A scan may suit a small table or broad filter.', id(scan)));
		if (redactedSql?.startsWith('SELECT * FROM ') && historySql(redactedSql, dialect)?.text === redactedSql) {
			findings.push(localize('nyala.analysis.projection', '{0} accompanies a wildcard projection. If you need only some columns, list them explicitly to reduce the returned data. Verify that the output still meets your needs.', id(scan)));
		}
		if (scan.alternateKeys) {
			findings.push(localize('nyala.analysis.alternatives', '{0} lists possible keys. Check statistics and the leading columns of those indexes before considering another index.', id(scan)));
		}
		const candidate = table && source && scans.length === 1 && !indexes.length && matchesSchema(scan) && indexCandidate(dialect, source, table, scan, sorted.length > 0);
		if (candidate && table) {
			indexSql = candidate.sql;
			findings.push(localize('nyala.analysis.candidate', '{0} and the approved query shape suggest testing an index on {1} ({2}). Check existing index prefixes, selectivity and write overhead before any change.', id(scan), table.name, candidate.keys));
		} else if (!table) {
			limitations.push(localize('nyala.analysis.chooseTable', 'Choose one table to check candidate index columns against its metadata.'));
		} else {
			limitations.push(localize('nyala.analysis.noCandidate', 'No draft. A candidate needs one matching table scan, simple equality filters or a matching sort, and verified non-primary columns without a known index conflict.'));
		}
		limitations.push(localize('nyala.analysis.noCatalog', 'Column metadata and index names cannot prove an index is missing. Check full definitions and statistics.'));
	}
	if (sorted.length) {
		findings.push(localize('nyala.analysis.sortAdvice', '{0} uses a sort or temporary B-tree. For ORDER BY, check whether an index matches the filter prefix and ordering. This step alone does not establish disk I/O.', id(sorted[0])));
	}
	if (indexes.length) {
		findings.push(localize('nyala.analysis.keyAdvice', '{0} uses an index. Check how many entries it scans before adding another index.', id(indexes[0])));
	}
	if (!findings.length) {
		limitations.push(localize('nyala.analysis.noEvidence', 'No supported scan, index or sort pattern was identified. Review the original plan.'));
	}
	return { nodes, findings, limitations, indexSql, metrics: { dialect, scans: scans.length, indexes: indexes.length, sorts: sorted.length, cost: operations[0].cost } };
}

export function comparePlans(before: INyalaPlanAnalysis, after: INyalaPlanAnalysis): readonly string[] {
	const a = before.metrics;
	const b = after.metrics;
	if (!a || !b || a.dialect !== b.dialect) {
		return [localize('nyala.analysis.incompatible', 'Comparison requires two supported plans from the same database engine.')];
	}
	const result = [
		localize('nyala.analysis.change', 'Before → after · Full table scans {0} → {1} · Index accesses {2} → {3} · Sort steps {4} → {5}', a.scans, b.scans, a.indexes, b.indexes, a.sorts, b.sorts)
	];
	if (a.cost !== undefined && b.cost !== undefined) {
		result.push(localize('nyala.analysis.changeCost', 'P1 estimated cost {0} → {1}', a.cost, b.cost));
	}
	result.push(localize('nyala.analysis.compareLimits', 'Compare equivalent queries with matching data, statistics and settings. Static plan changes do not establish a runtime improvement.'));
	return result;
}
