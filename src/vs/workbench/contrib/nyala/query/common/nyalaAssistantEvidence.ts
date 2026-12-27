/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError } from '../../../../../base/common/async.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { localize } from '../../../../../nls.js';
import { NyalaCell, NYALA_ERROR_KINDS } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaConnectionHandle, INyalaConnectionService, supportsDriver } from '../../connections/common/nyalaConnectionService.js';
import { historySql } from './nyalaHistorySql.js';
import type { INyalaPlanTable, NyalaPlanInput } from './nyalaPlanAnalysis.js';
import type { INyalaQueryBinding } from './nyalaQueryContext.js';
import type { INyalaExecutionRecord } from './nyalaQueryExecution.js';
import type { INyalaQueryResultsState } from './nyalaQueryResultsService.js';
import type { NyalaSqlDialect } from './nyalaSqlStatements.js';

type TableName = Pick<INyalaPlanTable, 'name' | 'schema'>;

export interface INyalaAssistantTable extends INyalaPlanTable {
	readonly columns: readonly { readonly name: string; readonly nativeType: string; readonly nullable: boolean; readonly primaryKey?: boolean }[];
	readonly omittedColumns: number;
}

// The catalog is database-controlled. Keep plain identifiers only, including non-Latin names.
// Reject common credential fields even in a table the user chose to describe.
function safeName(name: string): boolean {
	return /^[\p{L}_][\p{L}\p{N}_]{0,63}$/u.test(name)
		&& !/password|passwd|passphrase|secret|token|credential|api_?key|access_?key|private_?key|^(?:pwd|pass|auth)$|^(?:gh[pousr]_|github_pat_|sk_|pk_live_|AKIA|ASIA[A-Z0-9]|AIza|eyJ)/i.test(name);
}

// SQLite accepts free-form declarations. MySQL ENUM and SET types can contain actual values.
const knownTypes = new Set((
	'tinyint smallint mediumint bigint int integer int2 int4 int8 real double float float4 float8 numeric decimal money bool boolean bit uuid json jsonb ' +
	'date datetime timestamp time interval year text tinytext mediumtext longtext blob tinyblob mediumblob longblob bytea binary varbinary char varchar nchar nvarchar character'
).split(' '));

function safeType(type: string): string {
	const match = type.length <= 64 && /^([a-z0-9]+)(?: precision| varying)?(?:\(\d{1,5}(?:, ?\d{1,5})?\))?(?: unsigned| with(?:out)? time zone)?(?:\[\])?$/i.exec(type);
	return match && knownTypes.has(match[1].toLowerCase()) ? type : '?';
}

function session(connections: INyalaConnectionService, binding: INyalaQueryBinding, token: CancellationToken): INyalaConnectionHandle {
	CancellationToken.throwIfCanceled(token);
	const runtime = connections.runtimeState;
	const row = connections.connections.find(row => row.profile.profileId === binding.profileId);
	const handle = row?.handle;
	if (!binding.driver || !supportsDriver(connections, binding.driver) || runtime.status !== 'ready' || runtime.generation !== binding.runtimeGeneration
		|| row?.status !== 'connected' || row.profile.target.driver !== binding.driver || !handle || handle.profileId !== binding.profileId
		|| handle.runtimeGeneration !== binding.runtimeGeneration || handle.sessionId !== binding.sessionId || handle.sessionGeneration !== binding.sessionGeneration) {
		throw new Error(localize('nyala.assistant.stale', "The query connection changed. Reconnect and choose the evidence again."));
	}
	return handle;
}

function schemas(connections: INyalaConnectionService, binding: INyalaQueryBinding): readonly (string | undefined)[] {
	const target = connections.connections.find(row => row.profile.profileId === binding.profileId)?.profile.target;
	if (target?.driver === 'sqlite') {
		return [undefined];
	}
	if (target?.driver === 'mysql') {
		return [target.database].filter(safeName);
	}
	const catalog = connections.catalog(binding.profileId)?.schemas ?? [];
	const names = catalog.filter(safeName);
	return (names.includes('public') ? ['public', ...names.filter(name => name !== 'public')] : names).slice(0, 4);
}

// Metadata calls are shared with the connection tree. Cancellation stops waiting and discards
// late responses. No raw driver error, connection label or cursor enters assistant evidence.
async function metadata<T>(connections: INyalaConnectionService, binding: INyalaQueryBinding, token: CancellationToken, read: (handle: INyalaConnectionHandle) => Promise<T>): Promise<T> {
	const handle = session(connections, binding, token);
	let result: T;
	try {
		result = await raceCancellationError(read(handle), token);
	} catch {
		session(connections, binding, token);
		throw new Error(localize('nyala.assistant.metadataFailed', "Could not read metadata. Check the connection and finish any open transaction."));
	}
	session(connections, binding, token);
	return result;
}

/** Local picker only. One bounded page of table names per schema, no column lookups. */
export async function listAssistantTables(connections: INyalaConnectionService, binding: INyalaQueryBinding, token: CancellationToken): Promise<readonly TableName[]> {
	session(connections, binding, token);
	const tables: TableName[] = [];
	for (const schema of schemas(connections, binding)) {
		const page = await metadata(connections, binding, token, handle => connections.listObjects(handle, ['table'], undefined, schema));
		for (const object of page.objects.slice(0, 1000)) {
			if (object.kind === 'table' && safeName(object.name) && (object.schema === schema || (schema === undefined && object.schema === 'main'))) {
				tables.push({ schema, name: object.name });
			}
		}
	}
	return tables;
}

/** Only the explicit choice is described. Catalog index names carry no table or key mapping. */
export async function describeAssistantTable(connections: INyalaConnectionService, binding: INyalaQueryBinding, table: TableName, token: CancellationToken): Promise<INyalaAssistantTable> {
	session(connections, binding, token);
	const { name, schema } = table;
	if (!safeName(name) || !schemas(connections, binding).includes(schema)) {
		throw new Error(localize('nyala.assistant.tableScope', "Choose a table in the current connection."));
	}
	const result = await metadata(connections, binding, token, handle => connections.describe(handle, { name, schema }));
	const columns = result.columns.slice(0, 48).filter(column => safeName(column.name)).map(column => ({
		name: column.name, nativeType: safeType(column.nativeType), nullable: column.nullable, primaryKey: column.primaryKey
	}));
	return { name, schema, columns, indexes: [], omittedColumns: result.columns.length - columns.length };
}

export function assistantSchemaSummary(table: INyalaAssistantTable): readonly string[] {
	const name = table.schema ? table.schema + '.' + table.name : table.name;
	const lines = [localize('nyala.assistant.table', "Table {0}. Secondary indexes are unverified. A question mark indicates a withheld type.", name)];
	for (let i = 0; i < table.columns.length; i += 4) {
		lines.push(table.columns.slice(i, i + 4).map(column =>
			column.name + ' ' + column.nativeType + (column.nullable ? ' NULL' : ' NOT NULL') + (column.primaryKey ? ' PRIMARY KEY' : '')
		).join(', '));
	}
	if (table.omittedColumns) {
		lines.push(localize('nyala.assistant.omitted', "Omitted {0} columns due to privacy or size limits.", table.omittedColumns));
	}
	return lines;
}

const sqlitePlanPrefix = /^\s*EXPLAIN\s+QUERY\s+PLAN\s+/i;

export function redactAssistantSql(sql: string, dialect: NyalaSqlDialect): string | undefined {
	if (sql.length > 64 * 1024) {
		return undefined;
	}
	return historySql(dialect === 'sqlite' ? sql.replace(sqlitePlanPrefix, '') : sql, dialect)?.text;
}

function planId(cell: NyalaCell): number | undefined {
	return cell.type === 'int64' && /^\d{1,10}$/.test(cell.text) ? Number(cell.text) : undefined;
}

/** Local input for the plan analyzer only. Raw plans may include literals and must never be shared. */
export function assistantPlan(state: INyalaQueryResultsState, record: INyalaExecutionRecord): NyalaPlanInput | undefined {
	const { driver, mode, sql, queryId } = record.snapshot;
	if (record.abandoned || record.state !== 'completed' || state.phase !== 'ready' || state.hasMore || state.rowOffset || !state.rows.length
		|| state.queryId !== queryId || !state.resultId || record.resultIds.length !== 1 || state.resultId !== record.resultIds[0]) {
		return undefined;
	}
	if (driver === 'postgresql' || driver === 'mysql') {
		const cell = state.rows[0][0];
		return state.isExplain && mode === 'explain' && state.columns.length === 1 && state.rows.length === 1 && state.rows[0].length === 1
			&& cell?.type === 'string' && cell.value.length <= 512 * 1024 ? cell.value : undefined;
	}
	if (driver !== 'sqlite' || (mode !== 'statement' && mode !== 'selection') || state.isExplain || !sqlitePlanPrefix.test(sql) || state.rows.length > 256
		|| state.columns.length !== 4 || !['id', 'parent', 'notused', 'detail'].every((name, index) => state.columns[index].name === name)) {
		return undefined;
	}
	const nodes = [];
	for (const row of state.rows) {
		if (row.length !== 4) {
			return undefined;
		}
		const id = planId(row[0]);
		const parent = planId(row[1]);
		const detail = row[3];
		if (id === undefined || parent === undefined || detail.type !== 'string' || detail.value.length > 2048) {
			return undefined;
		}
		nodes.push({ id, parent, detail: detail.value });
	}
	return nodes;
}

// Count signs without rounding large integers or exposing individual values or aliases.
function sign(cell: NyalaCell): number | undefined {
	if (cell.type === 'float64') {
		return Number.isFinite(cell.value) ? Math.sign(cell.value) : undefined;
	}
	if ((cell.type === 'int64' || cell.type === 'decimal') && cell.text.length <= 256 && /^-?\d+(?:\.\d+)?$/.test(cell.text)) {
		return /[1-9]/.test(cell.text) ? (cell.text.startsWith('-') ? -1 : 1) : 0;
	}
	return undefined;
}

export function assistantResultSummary(state: INyalaQueryResultsState): readonly string[] {
	if (state.phase !== 'ready' || state.isExplain || !state.columns.length) {
		return [];
	}
	const sample = state.rows.slice(0, 256);
	const count = Math.min(10, state.columns.length);
	const lines = [localize('nyala.assistant.sample', "Sampled {0} rows and {1} columns from a window of {2} rows and {3} columns.", sample.length, count, state.rows.length, state.columns.length)];
	if (state.hasMore || state.rowOffset) {
		lines.push(localize('nyala.assistant.partial', "This window covers only part of the result."));
	}
	if (state.elapsedMs !== undefined && Number.isSafeInteger(state.elapsedMs) && state.elapsedMs >= 0) {
		lines.push(localize('nyala.assistant.elapsed', "Execution took {0} ms, excluding page reads.", state.elapsedMs));
	}
	for (let i = 0; i < count && sample.length; i++) {
		let nulls = 0, positive = 0, negative = 0, zero = 0;
		for (const row of sample) {
			const cell = row[i];
			if (cell?.type === 'null') {
				nulls++;
			} else if (cell) {
				switch (sign(cell)) {
					case 1: positive++; break;
					case -1: negative++; break;
					case 0: zero++; break;
				}
			}
		}
		lines.push(localize('nyala.assistant.stats', "Column {0} has {1} NULLs and {2} numeric values ({3} positive, {4} negative, {5} zero).", i + 1, nulls, positive + negative + zero, positive, negative, zero));
	}
	return lines;
}

function errorHint(kind: string, sqlState: string | null | undefined): string {
	switch (sqlState) {
		case '42P01': case '42S02': return localize('nyala.assistant.missingTable', "Check the table name, schema and identifier case.");
		case '42703': case '42S22': return localize('nyala.assistant.missingColumn', "Check the column name and its table alias against the selected schema.");
		case '23505': case '2067': case '1555': return localize('nyala.assistant.unique', "Check for a duplicate unique or primary key before retrying.");
	}
	switch (kind) {
		case 'SQL_SYNTAX': return localize('nyala.assistant.syntax', "Check SQL syntax, object names and quoting for this dialect.");
		case 'READ_ONLY_DENIED': return localize('nyala.assistant.readOnly', "Check for writes or side effects. Keep the statement read-only.");
		case 'PERMISSION_DENIED': return localize('nyala.assistant.permission', "Verify that the current role can access the selected objects.");
		case 'AUTH_FAILED': case 'TLS_ERROR': return localize('nyala.assistant.auth', "Check authentication and TLS settings locally. Keep credentials private.");
		case 'NETWORK_UNREACHABLE': case 'RUNTIME_LOST': case 'INVALID_SESSION': return localize('nyala.assistant.network', "Check connectivity and session status. Verify the last transaction outcome before reconnecting.");
		case 'QUERY_TIMEOUT': case 'RESOURCE_LIMIT': return localize('nyala.assistant.limit', "Review the plan for large scans or sorts and reduce the requested result size.");
		case 'UNKNOWN_COMMIT_STATUS': return localize('nyala.assistant.unknown', "The outcome is uncertain. Verify database state before any retry.");
		default: return localize('nyala.assistant.other', "Review local diagnostics and check the query context before retrying.");
	}
}

export function assistantErrorSummary(record: INyalaExecutionRecord): readonly string[] {
	if (record.abandoned || (record.state !== 'failed' && record.state !== 'unknown')) {
		return [];
	}
	const data = record.error?.data;
	const kind = data && Object.hasOwn(NYALA_ERROR_KINDS, data.kind) ? data.kind : 'UNKNOWN';
	const uncertain = record.state === 'unknown' || data?.executionRollback === 'unknown';
	return [localize('nyala.assistant.error', "Error category {0}.", kind), uncertain ? errorHint('UNKNOWN_COMMIT_STATUS', undefined) : errorHint(kind, data?.sqlState)];
}
