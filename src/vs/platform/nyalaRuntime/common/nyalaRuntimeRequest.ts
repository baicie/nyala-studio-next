/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Validation of the RPC parameters that may cross the renderer bridge (ADR 0006). The main
// process is the boundary: whatever the renderer sends is checked here against the v1 method
// schemas before it becomes a runtime request, and results the renderer receives are checked
// against the same generated contract. Nothing here reads a database or a file.

import { INyalaConnectionTestParams, INyalaConnectionTestParamsMysql, INyalaConnectionTestParamsPostgresql, INyalaConnectionTestParamsSqlite, INyalaQueryExecuteParams, INyalaResultExportParams, INyalaSchemaChangeParams, INyalaSchemaChangeParamsColumnsItem, INyalaSchemaChangeParamsForeignKeysItem, INyalaTransactionBeginParams, INyalaTransactionCommitParams, INyalaWriteApplyParams, INyalaWriteBeginParams, INyalaWriteSavepointParams } from './nyalaRuntimeContract.generated.js';
import { INyalaRuntimeErrorObject, isNyalaRequestId } from './nyalaRuntimeProtocol.js';

/** A request the runtime would refuse, raised before it is sent. */
export class NyalaRequestError extends Error {

	constructor(readonly safeDetail: string) {
		super(safeDetail);
		this.name = 'NyalaRequestError';
	}
}

/** A v1 id (`README.md` section 2): the generated id pattern, applied to session ids. */
const ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

export type INyalaSqliteTarget = INyalaConnectionTestParamsSqlite;
export type INyalaPostgresTarget = Omit<INyalaConnectionTestParamsPostgresql, 'password'>;
export type INyalaMysqlTarget = Omit<INyalaConnectionTestParamsMysql, 'password'>;
export type INyalaNetworkTarget = INyalaPostgresTarget | INyalaMysqlTarget;
export type INyalaConnectionTarget = INyalaSqliteTarget | INyalaNetworkTarget;

/**
 * The profile label and the actual connection target are checked separately. Reject
 * production markers, control characters and misleading directional formatting.
 */
export function isNyalaWriteNameAllowed(name: string): boolean {
	return name.length <= 4096 && !/prod|\u751f\u4ea7|[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/iu.test(name.normalize('NFKC'));
}

export interface INyalaSessionRef {
	readonly sessionId: string;
	readonly sessionGeneration: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(detail: string): never {
	throw new NyalaRequestError(detail);
}

function id(value: unknown, field: string): string {
	if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
		fail(`${field} must be a contract id`);
	}
	return value;
}

function generation(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
		fail('sessionGeneration must be a positive integer');
	}
	return value;
}

function limit(value: unknown): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 1000) {
		fail('limit must be an integer between 1 and 1000');
	}
	return value;
}

function boundedInteger(value: unknown, field: string, minimum: number, maximum: number): number {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
		fail(`${field} must be an integer between ${minimum} and ${maximum}`);
	}
	return value;
}

function validNetworkHost(host: unknown): host is string {
	if (typeof host !== 'string' || !host || host.length > 253) {
		return false;
	}
	if (host.includes(':')) {
		return /^[a-fA-F0-9:.]+$/.test(host) && URL.canParse(`https://[${host}]/`);
	}
	return host.split('.').every(part => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(part));
}

function postgresName(name: unknown): name is string {
	return typeof name === 'string' && name.length > 0 && name.length <= 63 && !/\p{Cc}/u.test(name) && new TextEncoder().encode(name).length <= 63;
}

function mysqlName(name: unknown, limit: number): name is string {
	return typeof name === 'string' && name.length > 0 && name.length <= limit && !/[\p{Cc}\p{Cs}\u{10000}-\u{10ffff}]/u.test(name);
}

/** Build a fresh, non-secret profile. Only the IPC boundary adds a transient password. */
export function connectionTarget(params: unknown): INyalaConnectionTarget {
	if (!isRecord(params)) {
		fail('parameters must be an object');
	}
	if (params.driver === 'postgresql' || params.driver === 'mysql') {
		const { driver, host, user, database, sslMode } = params;
		if (!validNetworkHost(host)) {
			fail('invalid database host');
		}
		if (driver === 'mysql') {
			if (!mysqlName(database, 64) || /[.\\/]/.test(database) || database.endsWith(' ') || !mysqlName(user, 32)) {
				fail('invalid MySQL database or user');
			}
		} else if (!postgresName(database) || !postgresName(user)) {
			fail('invalid PostgreSQL database or user');
		}
		const port = boundedInteger(params.port, 'port', 1, 65535);
		if (sslMode !== 'verify-full' && !(sslMode === 'disable' && (host === '127.0.0.1' || host === '::1'))) {
			fail('Network connections require verify-full outside the local loopback interface');
		}
		if (params.readOnly !== true) {
			fail('Database connections must be read-only');
		}
		return { driver, host, port, database, user, sslMode, readOnly: true };
	}
	if (params.driver !== 'sqlite') {
		fail('unsupported database driver');
	}
	const path = params.path;
	if (typeof path !== 'string' || path.length === 0) {
		fail('path must be a non-empty string');
	}
	if (!isAbsolutePath(path)) {
		fail('path must be absolute');
	}
	if (params.readOnly !== true) {
		fail('Database connections must be read-only');
	}
	// Only the fields the v1 schema of these methods declares are forwarded; anything else the
	// renderer sent is dropped rather than reaching the runtime.
	return { driver: 'sqlite', path, readOnly: params.readOnly };
}

export function connectionParams(params: unknown): INyalaConnectionTestParams {
	const target = connectionTarget(params);
	if (target.driver === 'sqlite' || !isRecord(params) || params.password === undefined) {
		return target;
	}
	const password = params.password;
	if (typeof password !== 'string' || password.includes('\0') || password.length > 4096 || new TextEncoder().encode(password).length > 4096) {
		fail('invalid database password field');
	}
	return { ...target, password };
}

/** Windows drive paths and POSIX absolute paths, without a `file:` URI. */
function isAbsolutePath(path: string): boolean {
	if (/^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')) {
		return true;
	}
	return path.startsWith('/') && !path.startsWith('//');
}

/** `connection.close` parameters. */
export function sessionRef(params: unknown): INyalaSessionRef {
	if (!isRecord(params)) {
		fail('parameters must be an object');
	}
	return { sessionId: id(params.sessionId, 'sessionId'), sessionGeneration: generation(params.sessionGeneration) };
}

/** `metadata.listObjects` parameters. */
export function listObjectsParams(params: unknown): { sessionId: string; sessionGeneration: number; schema?: string; kinds?: string[]; cursor?: string | null; limit: number; filter?: string } {
	if (!isRecord(params)) {
		fail('parameters must be an object');
	}
	const session = sessionRef(params);
	const result: { sessionId: string; sessionGeneration: number; schema?: string; kinds?: string[]; cursor?: string | null; limit: number; filter?: string } = {
		...session,
		limit: limit(params.limit),
	};
	if (params.schema !== undefined) {
		if (typeof params.schema !== 'string' || params.schema.length === 0) {
			fail('schema must be a non-empty string');
		}
		result.schema = params.schema;
	}
	if (params.filter !== undefined) {
		if (typeof params.filter !== 'string' || !params.filter || params.filter.length > 256 || params.filter.includes('\0') || /[\ud800-\udfff]/u.test(params.filter) || Array.from(params.filter).length > 128) {
			fail('filter must contain 1 to 128 Unicode characters without NUL');
		}
		result.filter = params.filter;
	}
	if (params.kinds !== undefined) {
		if (!Array.isArray(params.kinds) || params.kinds.length === 0) {
			fail('kinds must be a non-empty array');
		}
		if (new Set(params.kinds).size !== params.kinds.length || (params.kinds.includes('schema') && (params.kinds.length !== 1 || params.schema !== undefined))) {
			fail('schema must be requested separately and object kinds must be unique');
		}
		for (const kind of params.kinds) {
			if (kind !== 'table' && kind !== 'view' && kind !== 'index' && kind !== 'schema') {
				fail('unsupported metadata kind');
			}
		}
		result.kinds = [...params.kinds];
	}
	if (params.cursor !== undefined && params.cursor !== null) {
		if (typeof params.cursor !== 'string') {
			fail('cursor must be a string or null');
		}
		result.cursor = params.cursor;
	}
	return result;
}

/** `metadata.describe` parameters. */
export function describeParams(params: unknown): { sessionId: string; sessionGeneration: number; object: { schema?: string; name: string }; details?: boolean } {
	if (!isRecord(params)) {
		fail('parameters must be an object');
	}
	const session = sessionRef(params);
	const object = params.object;
	if (!isRecord(object) || typeof object.name !== 'string' || object.name.length === 0) {
		fail('object must name a table or view');
	}
	if (object.schema !== undefined && (typeof object.schema !== 'string' || object.schema.length === 0)) {
		fail('object.schema must be a non-empty string');
	}
	if (params.details !== undefined && typeof params.details !== 'boolean') {
		fail('details must be a boolean');
	}
	return {
		...session,
		...(params.details !== undefined ? { details: params.details } : {}),
		object: object.schema === undefined ? { name: object.name } : { schema: object.schema, name: object.name },
	};
}

function transactionOwner(params: Record<string, unknown>): INyalaTransactionBeginParams {
	if (!isNyalaRequestId(params.ownerId) || !isNyalaRequestId(params.sessionId)) {
		fail('invalid transaction owner or session');
	}
	return { ...sessionRef(params), ownerId: params.ownerId };
}

function transactionRef(params: Record<string, unknown>): INyalaTransactionCommitParams {
	if (!isNyalaRequestId(params.transactionId)) {
		fail('a valid transaction id is required');
	}
	return { ...transactionOwner(params), transactionId: params.transactionId };
}

/** Control messages have a closed schema. Only a commit can carry an extra confirmation. */
export function transactionParams(params: unknown, action: 'begin'): INyalaTransactionBeginParams;
export function transactionParams(params: unknown, action: 'commit' | 'finish'): INyalaTransactionCommitParams;
export function transactionParams(params: unknown, action: 'begin' | 'commit' | 'finish'): INyalaTransactionBeginParams | INyalaTransactionCommitParams {
	if (!isRecord(params)) {
		fail('invalid transaction parameters');
	}
	const { confirmed, ...reference } = params;
	if (Object.hasOwn(params, 'confirmed') && (action !== 'commit' || confirmed !== true)) {
		fail('invalid commit confirmation');
	}
	if (Object.keys(reference).some(key => !['sessionId', 'sessionGeneration', 'ownerId'].includes(key) && !(action !== 'begin' && key === 'transactionId'))) {
		fail('invalid transaction parameters');
	}
	if (action === 'begin') {
		return transactionOwner(reference);
	}
	const ref = transactionRef(reference);
	return confirmed === true ? { ...ref, confirmed } : ref;
}

export function writeBeginParams(params: unknown): INyalaWriteBeginParams {
	if (!isRecord(params)) {
		fail('invalid write request');
	}
	const { environment, confirmed, ...owner } = params;
	if ((environment !== 'development' && environment !== 'test') || confirmed !== true) {
		fail('a confirmed non-production environment is required');
	}
	return { ...transactionParams(owner, 'begin'), environment, confirmed };
}

export function writeSavepointParams(params: unknown): INyalaWriteSavepointParams {
	if (!isRecord(params)) {
		fail('invalid savepoint request');
	}
	const { action, ...reference } = params;
	if (action !== 'create' && action !== 'rollback' && action !== 'release') {
		fail('invalid savepoint action');
	}
	return { ...transactionParams(reference, 'finish'), action };
}

/** Bound the whole batch before framing. SQL parsing and row limits are enforced by Rust. */
export function writeApplyParams(params: unknown): INyalaWriteApplyParams {
	if (!isRecord(params)) {
		fail('invalid write request');
	}
	const { statements, ...reference } = params;
	const transaction = transactionParams(reference, 'finish');
	if (!Array.isArray(statements) || statements.length < 1 || statements.length > 100) {
		fail('expected 1 to 100 write statements');
	}
	const encoder = new TextEncoder();
	let bytes = 0;
	const batch = Array.from(statements, (entry: unknown) => {
		if (!isRecord(entry) || Object.keys(entry).some(key => !['sql', 'bindings', 'expectOne'].includes(key))) {
			fail('invalid write statement');
		}
		const { sql, expectOne } = entry;
		if (typeof sql !== 'string' || sql.length > 16384 || !sql.trim() || /[\0\p{Cs}]/u.test(sql)) {
			fail('invalid write SQL');
		}
		const length = encoder.encode(sql).length;
		if (length > 16384 || (Object.hasOwn(entry, 'expectOne') && typeof expectOne !== 'boolean')) {
			fail('invalid statement length or row expectation');
		}
		bytes += length;
		const bindings = Object.hasOwn(entry, 'bindings') ? bindingList(entry.bindings, size => bytes += size) : undefined;
		if (bytes > MAX_SQL_BYTES) {
			fail('write batch exceeds 1 MiB');
		}
		return { sql, ...(bindings ? { bindings } : {}), ...(typeof expectOne === 'boolean' ? { expectOne } : {}) };
	});
	return { ...transaction, statements: batch };
}

/** Operation-specific fields. Only createTable.foreignKeys is optional. */
const schemaFields = {
	createTable: ['columns', 'foreignKeys'],
	renameTable: ['newName'],
	dropTable: [],
	addColumn: ['columns'],
	changeColumn: ['name', 'columns'],
	renameColumn: ['name', 'newName'],
	dropColumn: ['name'],
	createIndex: ['name', 'keys'],
	createUnique: ['name', 'keys'],
	dropIndex: ['name'],
	addForeignKey: ['name', 'keys', 'referenceTable', 'referenceColumns'],
	dropForeignKey: ['name'],
	createView: ['referenceTable', 'keys'],
	replaceView: ['referenceTable', 'keys'],
	dropView: [],
} satisfies Record<INyalaSchemaChangeParams['operation'], (keyof INyalaSchemaChangeParams)[]>;

function schemaIdentifier(value: unknown): string {
	if (typeof value !== 'string' || value.length > 63 || !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(value) || new TextEncoder().encode(value).length > 63) {
		fail('invalid schema identifier');
	}
	return value;
}

function schemaList<T>(input: unknown, limit: number, parse: (item: unknown) => T, key: (item: T) => string): T[] {
	if (!Array.isArray(input) || !input.length || input.length > limit) {
		fail('invalid schema list size');
	}
	const items = Array.from(input, parse);
	if (new Set(items.map(item => key(item).toLowerCase())).size !== items.length) {
		fail('duplicate schema item');
	}
	return items;
}

function schemaKeys(value: unknown): string[] {
	return schemaList(value, 32, schemaIdentifier, item => item);
}

function schemaColumn(input: unknown): INyalaSchemaChangeParamsColumnsItem {
	if (!isRecord(input) || Object.keys(input).some(k => !['name', 'type', 'nullable', 'primaryKey', 'defaultValue'].includes(k))) {
		fail('invalid schema column');
	}
	const { type, nullable, primaryKey, defaultValue } = input;
	if ((type !== 'integer' && type !== 'bigint' && type !== 'text' && type !== 'varchar' && type !== 'real' &&
		type !== 'decimal' && type !== 'boolean' && type !== 'date' && type !== 'timestamp') ||
		typeof nullable !== 'boolean' || typeof primaryKey !== 'boolean' || (nullable && primaryKey)) {
		fail('invalid schema column type or flags');
	}
	if (Object.hasOwn(input, 'defaultValue') && (typeof defaultValue !== 'string' || defaultValue.length > 512 ||
		[...defaultValue].length > 256 || /[\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(defaultValue))) {
		fail('invalid column default literal');
	}
	return { name: schemaIdentifier(input.name), type, nullable, primaryKey, ...(typeof defaultValue === 'string' ? { defaultValue } : {}) };
}

function schemaForeignKey(input: unknown): INyalaSchemaChangeParamsForeignKeysItem {
	if (!isRecord(input) || Object.keys(input).some(k => !['name', 'columns', 'referenceTable', 'referenceColumns'].includes(k))) {
		fail('invalid foreign key');
	}
	const columns = schemaKeys(input.columns);
	const referenceColumns = schemaKeys(input.referenceColumns);
	if (columns.length !== referenceColumns.length) {
		fail('foreign key columns do not match');
	}
	return { name: schemaIdentifier(input.name), columns, referenceTable: schemaIdentifier(input.referenceTable), referenceColumns };
}

/** Only for comparing the preview and acknowledgement. Never submit this text as executable SQL. */
export function isNyalaSchemaSql(text: unknown): text is string {
	return typeof text === 'string' && text.length <= 16384 && !!text.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text) && new TextEncoder().encode(text).length <= 16384;
}

/** Copy all nested data before awaiting the separate native confirmation. */
export function schemaChangeParams(params: unknown): INyalaSchemaChangeParams {
	if (!isRecord(params) || typeof params.operation !== 'string' || !Object.hasOwn(schemaFields, params.operation)) {
		fail('invalid schema change operation');
	}
	const operation = params.operation as INyalaSchemaChangeParams['operation'];
	const { mode, environment, confirmed, expectedSql } = params;
	let authorization: Pick<INyalaSchemaChangeParams, 'environment' | 'confirmed' | 'expectedSql'> = {};
	if (mode === 'apply') {
		if ((environment !== 'test' && environment !== 'development') || confirmed !== true || !isNyalaSchemaSql(expectedSql)) {
			fail('invalid schema change authorization');
		}
		authorization = { environment, confirmed, expectedSql };
	} else if (mode !== 'preview') {
		fail('invalid schema change mode');
	}
	const fields: readonly string[] = schemaFields[operation];
	const allowed = ['sessionId', 'sessionGeneration', 'ownerId', 'mode', 'operation', 'schema', 'table', ...fields];
	if (mode === 'apply') {
		allowed.push('environment', 'confirmed', 'expectedSql');
	}
	if (Object.keys(params).some(k => !allowed.includes(k)) || fields.some(k => k !== 'foreignKeys' && !Object.hasOwn(params, k))) {
		fail('unexpected schema change fields');
	}
	const columns = fields.includes('columns') ? schemaList(params.columns, operation === 'createTable' ? 32 : 1, schemaColumn, item => item.name) : undefined;
	if (columns && operation !== 'createTable' && (columns[0].primaryKey || (operation === 'changeColumn' && params.name !== columns[0].name))) {
		fail('invalid alteration of a column');
	}
	const keys = fields.includes('keys') ? schemaKeys(params.keys) : undefined;
	const referenceColumns = fields.includes('referenceColumns') ? schemaKeys(params.referenceColumns) : undefined;
	if (referenceColumns && referenceColumns.length !== keys?.length) {
		fail('foreign key columns do not match');
	}
	return {
		...transactionOwner(params), mode, operation, schema: schemaIdentifier(params.schema), table: schemaIdentifier(params.table),
		...(fields.includes('name') ? { name: schemaIdentifier(params.name) } : {}),
		...(fields.includes('newName') ? { newName: schemaIdentifier(params.newName) } : {}),
		...(fields.includes('referenceTable') ? { referenceTable: schemaIdentifier(params.referenceTable) } : {}),
		...(columns ? { columns } : {}),
		...(keys ? { keys } : {}),
		...(referenceColumns ? { referenceColumns } : {}),
		...(Object.hasOwn(params, 'foreignKeys') ? { foreignKeys: schemaList(params.foreignKeys, 8, schemaForeignKey, item => item.name) } : {}),
		...authorization,
	};
}

/** The declared v1 modes of `query.execute`; `statement` and `selection` run one statement each. */
export type NyalaExecuteMode = INyalaQueryExecuteParams['mode'];

export type INyalaExecuteRequest = Omit<INyalaQueryExecuteParams, 'cancelTokenId'>;

/** Largest SQL text the bridge forwards: the frame limit is 8 MiB, this leaves room for the envelope. */
export const MAX_SQL_BYTES = 1024 * 1024;

function bindingList(values: unknown, countBytes?: (size: number) => void): NonNullable<INyalaExecuteRequest['bindings']> {
	if (!Array.isArray(values) || values.length < 1 || values.length > 64) {
		fail('invalid parameter list');
	}
	const encoder = new TextEncoder();
	return Array.from(values, (entry: unknown) => {
		if (!isRecord(entry) || Object.keys(entry).length !== 2 || !Object.hasOwn(entry, 'type') || !Object.hasOwn(entry, 'value')) {
			fail('invalid binding');
		}
		const { type, value } = entry;
		if ((type !== 'text' && type !== 'integer' && type !== 'real' && type !== 'boolean' && type !== 'null')
			|| typeof value !== 'string' || value.length > 4096 || /[\0\p{Cs}]/u.test(value) || (type === 'null' && value !== '')) {
			fail('invalid binding type or size');
		}
		const size = encoder.encode(value).length;
		if (size > 4096) {
			fail('invalid binding type or size');
		}
		countBytes?.(size);
		return { type, value };
	});
}

/** Never drop a partial transaction reference and accidentally dispatch a standalone query. */
export function executeParams(params: unknown): INyalaExecuteRequest {
	if (!isRecord(params)) {
		fail('parameters must be an object');
	}
	const transactional = Object.hasOwn(params, 'ownerId') || Object.hasOwn(params, 'transactionId');
	const session = transactional ? transactionRef(params) : sessionRef(params);
	if (transactional && params.mode !== 'statement' && params.mode !== 'selection') {
		fail('manual transactions accept only single queries');
	}
	const sql = params.sql;
	if (typeof sql !== 'string' || sql.trim().length === 0) {
		fail('sql must be a non-empty string');
	}
	if (sql.length > MAX_SQL_BYTES) {
		fail(`sql must be at most ${MAX_SQL_BYTES} characters`);
	}
	if (params.mode !== 'statement' && params.mode !== 'selection' && params.mode !== 'script' && params.mode !== 'explain') {
		fail('mode must be statement, selection, script or explain');
	}
	if (params.bindings !== undefined && params.mode !== 'statement' && params.mode !== 'selection') {
		fail('invalid parameter list');
	}
	const bindings = params.bindings === undefined ? undefined : bindingList(params.bindings);
	return {
		...session,
		sql,
		...(bindings ? { bindings } : {}),
		mode: params.mode,
		timeoutMs: boundedInteger(params.timeoutMs, 'timeoutMs', 1, 600_000),
		maxInitialRows: boundedInteger(params.maxInitialRows, 'maxInitialRows', 1, 10_000),
	};
}

/** `query.cancel` parameters. `reason` is optional and only labels the request. */
export function cancelParams(params: unknown): { executionId: string; reason?: 'user' | 'timeout' | 'shutdown' } {
	if (!isRecord(params)) {
		fail('parameters must be an object');
	}
	const result: { executionId: string; reason?: 'user' | 'timeout' | 'shutdown' } = { executionId: id(params.executionId, 'executionId') };
	if (params.reason !== undefined) {
		if (params.reason !== 'user' && params.reason !== 'timeout' && params.reason !== 'shutdown') {
			fail('reason must be user, timeout or shutdown');
		}
		result.reason = params.reason;
	}
	return result;
}

/** `query.getState` parameters. */
export function executionRef(params: unknown): { executionId: string } {
	if (!isRecord(params)) {
		fail('parameters must be an object');
	}
	return { executionId: id(params.executionId, 'executionId') };
}

/** `result.fetchPage` parameters. `cursor` is opaque to the bridge and bounded in length. */
export function fetchPageParams(params: unknown): { resultId: string; limit: number; cursor?: string | null } {
	if (!isRecord(params)) {
		fail('parameters must be an object');
	}
	const result: { resultId: string; limit: number; cursor?: string | null } = {
		resultId: id(params.resultId, 'resultId'),
		limit: limit(params.limit),
	};
	if (params.cursor !== undefined) {
		if (params.cursor === null) {
			result.cursor = null;
		} else if (typeof params.cursor !== 'string' || params.cursor.length > 512) {
			fail('cursor must be a string of at most 512 characters or null');
		} else {
			result.cursor = params.cursor;
		}
	}
	return result;
}

export function exportParams(params: unknown): INyalaResultExportParams {
	if (!isRecord(params) || Object.keys(params).some(key => !['sessionId', 'sessionGeneration', 'executionId', 'resultId', 'format', 'cursor'].includes(key))) {
		fail('invalid export parameters');
	}
	if (params.format !== 'csv' && params.format !== 'json') {
		fail('format must be csv or json');
	}
	if (params.cursor !== null && (typeof params.cursor !== 'string' || !params.cursor.length || params.cursor.length > 512)) {
		fail('invalid export cursor');
	}
	return { ...sessionRef(params), ...executionRef(params), ...resultRef(params), format: params.format, cursor: params.cursor };
}

/** `result.release` parameters. */
export function resultRef(params: unknown): { resultId: string } {
	if (!isRecord(params)) {
		fail('parameters must be an object');
	}
	return { resultId: id(params.resultId, 'resultId') };
}

/** The generated error object a failed bridge call carries back, when `error` is one. */
export function asRuntimeError(error: unknown): INyalaRuntimeErrorObject | undefined {
	if (!isRecord(error) || typeof error.code !== 'number' || typeof error.message !== 'string' || !isRecord(error.data)) {
		return undefined;
	}
	const data = error.data;
	if (typeof data.kind !== 'string' || typeof data.retryable !== 'boolean') {
		return undefined;
	}
	return error as unknown as INyalaRuntimeErrorObject;
}
