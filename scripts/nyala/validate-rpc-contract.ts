/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const FRAME_PREFIX_BYTES = 4;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const SCHEMA_PATH = 'nyala/rpc/v1/nyala-rpc.v1.schema.json';
const ERROR_CODES_PATH = 'nyala/rpc/v1/error-codes.json';
const CONFORMANCE_PATH = 'nyala/rpc/v1/conformance.ndjson';
const CONTRACT_README_PATH = 'nyala/rpc/README.md';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const readLines = path => readFileSync(path, 'utf8').split('\n').filter(line => line.trim().length > 0);

//#region Framing

/** 4-byte little-endian length prefix + UTF-8 JSON; must match the Rust implementation byte for byte. */
function encodeFrame(text) {
	const payload = Buffer.from(text, 'utf8');
	assert.ok(payload.length > 0, 'empty payload cannot be framed');
	assert.ok(payload.length <= MAX_FRAME_BYTES, `payload exceeds frameMaxBytes: ${payload.length}`);
	const prefix = Buffer.alloc(FRAME_PREFIX_BYTES);
	prefix.writeUInt32LE(payload.length, 0);
	return Buffer.concat([prefix, payload]);
}

/** Incremental decoder: accepts arbitrarily split chunks and handles partial and coalesced frames. */
class FrameDecoder {

	constructor(maxBytes = MAX_FRAME_BYTES) {
		this.buffer = Buffer.alloc(0);
		this.maxBytes = maxBytes;
	}

	push(chunk) {
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
		const frames = [];
		while (this.buffer.length >= FRAME_PREFIX_BYTES) {
			const length = this.buffer.readUInt32LE(0);
			assert.notEqual(length, 0, 'zero-length frame must be rejected with INVALID_REQUEST');
			assert.ok(length <= this.maxBytes, `frame of ${length} bytes exceeds frameMaxBytes ${this.maxBytes} and must be rejected with RESOURCE_LIMIT`);
			if (this.buffer.length < FRAME_PREFIX_BYTES + length) {
				break;
			}
			frames.push(this.buffer.subarray(FRAME_PREFIX_BYTES, FRAME_PREFIX_BYTES + length).toString('utf8'));
			this.buffer = this.buffer.subarray(FRAME_PREFIX_BYTES + length);
		}
		return frames;
	}

	get pendingBytes() {
		return this.buffer.length;
	}
}

//#endregion

//#region JSON Schema subset evaluator (only the keywords this contract uses)

const typeOf = value => {
	if (value === null) {
		return 'null';
	}
	if (Array.isArray(value)) {
		return 'array';
	}
	return typeof value;
};

const matchesType = (value, type) => {
	switch (type) {
		case 'null': return value === null;
		case 'array': return Array.isArray(value);
		case 'object': return typeOf(value) === 'object';
		case 'integer': return Number.isInteger(value);
		case 'number': return typeof value === 'number' && Number.isFinite(value);
		case 'string': return typeof value === 'string';
		case 'boolean': return typeof value === 'boolean';
		default: throw new Error(`unsupported schema type: ${type}`);
	}
};

const resolveRef = (ref, root) => {
	assert.ok(ref.startsWith('#/'), `only local refs are supported: ${ref}`);
	return ref.slice(2).split('/').reduce((node, key) => {
		assert.ok(node && Object.hasOwn(node, key), `unresolvable $ref: ${ref}`);
		return node[key];
	}, root);
};

function validate(value, schema, path, root, errors) {
	if (schema.$ref) {
		validate(value, resolveRef(schema.$ref, root), path, root, errors);
		return;
	}

	if (schema.oneOf) {
		const matches = schema.oneOf.filter(branch => {
			const branchErrors = [];
			validate(value, branch, path, root, branchErrors);
			return branchErrors.length === 0;
		});
		if (matches.length !== 1) {
			errors.push(`${path}: expected exactly one oneOf branch to match, matched ${matches.length}`);
		}
	}

	if (schema.type !== undefined) {
		const types = Array.isArray(schema.type) ? schema.type : [schema.type];
		if (!types.some(type => matchesType(value, type))) {
			errors.push(`${path}: expected type ${types.join('|')}, got ${typeOf(value)}`);
			return;
		}
	}

	if (schema.const !== undefined && value !== schema.const) {
		errors.push(`${path}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
	}

	if (schema.enum !== undefined && !schema.enum.includes(value)) {
		errors.push(`${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
	}

	if (typeof value === 'string') {
		if (schema.minLength !== undefined && value.length < schema.minLength) {
			errors.push(`${path}: string shorter than ${schema.minLength}`);
		}
		if (schema.maxLength !== undefined && Array.from(value).length > schema.maxLength) {
			errors.push(`${path}: string longer than ${schema.maxLength}`);
		}
		if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
			errors.push(`${path}: string does not match pattern ${schema.pattern}`);
		}
	}

	if (typeof value === 'number') {
		if (schema.minimum !== undefined && value < schema.minimum) {
			errors.push(`${path}: number below minimum ${schema.minimum}`);
		}
		if (schema.maximum !== undefined && value > schema.maximum) {
			errors.push(`${path}: number above maximum ${schema.maximum}`);
		}
	}

	if (Array.isArray(value)) {
		if (schema.minItems !== undefined && value.length < schema.minItems) {
			errors.push(`${path}: fewer than ${schema.minItems} items`);
		}
		if (schema.maxItems !== undefined && value.length > schema.maxItems) {
			errors.push(`${path}: more than ${schema.maxItems} items`);
		}
		if (schema.uniqueItems) {
			const seen = new Set(value.map(item => JSON.stringify(item)));
			if (seen.size !== value.length) {
				errors.push(`${path}: items are not unique`);
			}
		}
		if (schema.items) {
			value.forEach((item, index) => validate(item, schema.items, `${path}[${index}]`, root, errors));
		}
	}

	if (typeOf(value) === 'object') {
		const keys = Object.keys(value);
		if (schema.minProperties !== undefined && keys.length < schema.minProperties) {
			errors.push(`${path}: fewer than ${schema.minProperties} properties`);
		}
		if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) {
			errors.push(`${path}: more than ${schema.maxProperties} properties`);
		}
		for (const required of schema.required ?? []) {
			if (!Object.hasOwn(value, required)) {
				errors.push(`${path}: missing required property "${required}"`);
			}
		}
		for (const key of keys) {
			for (const dependency of schema.dependentRequired?.[key] ?? []) {
				if (!Object.hasOwn(value, dependency)) {
					errors.push(`${path}: ${key} requires ${dependency}`);
				}
			}
			const declared = schema.properties?.[key];
			if (declared) {
				validate(value[key], declared, `${path}.${key}`, root, errors);
			} else if (schema.additionalProperties === false) {
				errors.push(`${path}: unexpected property "${key}"`);
			} else if (schema.additionalProperties) {
				validate(value[key], schema.additionalProperties, `${path}.${key}`, root, errors);
			}
		}
	}
}

let rootSchema = null;

const collectErrors = (value, schema, path = '$') => {
	const errors = [];
	validate(value, schema, path, rootSchema ?? schema, errors);
	return errors;
};

//#endregion

//#region Assertion helpers

const failures = [];
const check = (condition, message) => {
	if (!condition) {
		failures.push(message);
	}
};

//#endregion

// ---- 1. Framing regression ----
const sampleTexts = readLines(CONFORMANCE_PATH);
const encoded = sampleTexts.map(encodeFrame);

const byteWiseDecoder = new FrameDecoder();
const byteWiseFrames = [];
for (const frame of encoded) {
	for (const byte of frame) {
		byteWiseFrames.push(...byteWiseDecoder.push(Buffer.from([byte])));
	}
}
check(byteWiseFrames.length === sampleTexts.length, `frame decoder must recover ${sampleTexts.length} frames byte-by-byte, got ${byteWiseFrames.length}`);
check(byteWiseFrames.every((text, index) => text === sampleTexts[index]), 'frame decoder must preserve payload order and content');
check(byteWiseDecoder.pendingBytes === 0, 'frame decoder must not retain bytes after complete frames');

const gluedDecoder = new FrameDecoder();
const gluedFrames = gluedDecoder.push(Buffer.concat(encoded));
check(gluedFrames.length === sampleTexts.length, 'frame decoder must split glued frames');

checkThrows(() => new FrameDecoder().push(Buffer.alloc(FRAME_PREFIX_BYTES)), 'zero-length frame', 'zero-length frame must throw');
checkThrows(() => {
	const prefix = Buffer.alloc(FRAME_PREFIX_BYTES);
	prefix.writeUInt32LE(MAX_FRAME_BYTES + 1, 0);
	new FrameDecoder().push(prefix);
}, 'oversize frame', 'frame above frameMaxBytes must throw');

const halfFrame = encoded[0].subarray(0, encoded[0].length - 4);
check(new FrameDecoder().push(halfFrame).length === 0, 'partial frame must not be emitted before the payload is complete');

function checkThrows(fn, label, message) {
	let threw = false;
	try {
		fn();
	} catch {
		threw = true;
	}
	check(threw, `${label}: ${message}`);
}

// ---- 2. Schema validation ----
const schema = readJson(SCHEMA_PATH);
rootSchema = schema;
const messages = sampleTexts.map((text, index) => {
	const value = JSON.parse(text);
	const errors = collectErrors(value, schema);
	check(errors.length === 0, `${CONFORMANCE_PATH}:${index + 1} schema violation -> ${errors.join('; ')}`);
	return { index: index + 1, value };
});

// ---- 2b. Negative controls: prove schema validation is not a no-op ----
const helloRequest = messages[0].value;
const { params: _helloParams, ...helloWithoutParams } = helloRequest;
const executeRequest = messages.find(({ value }) => value.method === 'query.execute').value;
// The stdio replay corpus remains usable without a database server.
const postgres = { driver: 'postgresql', readOnly: true, host: 'db.example', port: 5432, database: 'shop', user: 'reader', sslMode: 'verify-full' };
const mysql = { ...postgres, driver: 'mysql', port: 3306 };
const sampleRequest = (params, method = 'connection.test') => ({ jsonrpc: '2.0', id: 'rq_sample', method, params });
const owner = { sessionId: 's_1', sessionGeneration: 1, ownerId: 'tab_1' };
const column = { name: 'id', type: 'integer', nullable: false, primaryKey: true };
const create = { ...owner, mode: 'preview', operation: 'createTable', schema: 'main', table: 't', columns: [column] };
const change = { ...create, mode: 'apply', confirmed: true, environment: 'test', expectedSql: 'CREATE TABLE "main"."t" ("id" INTEGER NOT NULL, PRIMARY KEY ("id"))' };
const transaction = { ...owner, transactionId: 'tx_1' };
const statement = { sql: 'DELETE FROM t WHERE id = ?', bindings: [{ type: 'integer', value: '8' }], expectOne: true };
const exportParams = { sessionId: 's_1', sessionGeneration: 1, executionId: 'ex_1', resultId: 'rs_1', format: 'csv', cursor: null };
for (const request of [
	sampleRequest({ ...helloRequest.params, protocolMinor: 4, supportedFeatures: ['mysql', 'mysql.tools', 'query.execute', 'query.explain', 'result.export'] }, 'runtime.hello'),
	sampleRequest({ ...executeRequest.params, mode: 'explain' }, 'query.execute'),
	sampleRequest({ ...executeRequest.params, sql: 'SELECT ?', bindings: [{ type: 'integer', value: '1' }] }, 'query.execute'),
	sampleRequest({ ...owner, environment: 'test', confirmed: true }, 'write.begin'),
	sampleRequest({ ...transaction, statements: [statement] }, 'write.apply'),
	sampleRequest({ ...transaction, action: 'rollback' }, 'write.savepoint'),
	sampleRequest({ ...transaction, confirmed: true }, 'transaction.commit'),
	sampleRequest(owner, 'transaction.begin'),
	sampleRequest(create, 'schema.change'),
	sampleRequest(change, 'schema.change'),
	sampleRequest(transaction, 'transaction.commit'),
	sampleRequest(transaction, 'transaction.rollback'),
	sampleRequest({ ...executeRequest.params, ...transaction }, 'query.execute'),
	sampleRequest(exportParams, 'result.export'),
	sampleRequest({ ...exportParams, format: 'json', cursor: 'next' }, 'result.export'),
	sampleRequest(mysql), sampleRequest({ ...mysql, profileId: 'p_1', password: 'fixture' }, 'connection.open'),
	sampleRequest(postgres), sampleRequest({ ...postgres, profileId: 'p_1', password: 'fixture' }, 'connection.open'),
	sampleRequest({ sessionId: 's_1', sessionGeneration: 1, kinds: ['schema'], limit: 100 }, 'metadata.listObjects')
]) {
	check(!collectErrors(request, schema).length, `RPC ${request.method} must conform`);
}
const chunk = { text: 'a,b', hasMore: false, nextCursor: null, rowCount: 3 };
const chunkSchema = schema.$defs['method.result.export.result'];
check(!collectErrors(chunk, chunkSchema).length, 'export response must conform');
check(collectErrors({ ...chunk, rowCount: 10001 }, chunkSchema).length > 0, 'export row count is bounded');
for (const [action, state] of [['begin', 'active'], ['commit', 'committed'], ['rollback', 'rolledBack']]) {
	const result = schema.$defs[`method.transaction.${action}.result`];
	check(!collectErrors({ transactionId: 'tx_1', state }, result).length, `${action} success must conform`);
	check(collectErrors({ transactionId: 'tx_1', state: 'unknown' }, result).length > 0, 'unknown cannot be a success');
}
const applied = { transactionId: 'tx_1', statementCount: 1, affectedRows: 1 };
const applySchema = schema.$defs['method.write.apply.result'];
check(!collectErrors(applied, applySchema).length, 'write result must conform');
for (const invalid of [{ statementCount: 0 }, { statementCount: 101 }, { affectedRows: -1 }, { affectedRows: 10001 }, { sql: 'extra' }]) {
	check(collectErrors({ ...applied, ...invalid }, applySchema).length > 0, 'write result must be bounded');
}
const catalog = schema.$defs['method.metadata.describe.result'];
const columns = [{ name: 'id', nativeType: 'int', nullable: false, ordinal: 0, defaultValue: '7', comment: 'Identifier' }];
const details = { indexes: [], constraints: [], rowCount: '9007199254740993', estimated: true };
check(!collectErrors({ columns, details }, catalog).length, 'object details must keep decimal row counts');
for (const change of [{ rowCount: 1 }, { rowCount: '-1' }, { ddl: 'unattributed' }, { constraints: [{ name: 'x', kind: 'unknown', definition: 'x' }] }, { indexes: null }]) {
	check(collectErrors({ columns, details: { ...details, ...change } }, catalog).length > 0, 'malformed object details are rejected');
}
const schemaChange = schema.$defs['method.schema.change.result'];
const preview = { state: 'preview', sql: change.expectedSql, destructive: false, implicitCommit: false };
check(!collectErrors(preview, schemaChange).length, 'schema preview must conform');
check(!collectErrors({ ...preview, state: 'applied' }, schemaChange).length, 'schema acknowledgement must conform');
for (const invalid of [{ state: 'pending' }, { sql: '' }, { sql: 'x'.repeat(16385) }, { destructive: 1 }, { implicitCommit: null }, { extra: true }]) {
	check(collectErrors({ ...preview, ...invalid }, schemaChange).length > 0, 'unexpected schema change response');
}
const brokenSamples = [
	['raw DDL', sampleRequest({ ...create, sql: 'DROP TABLE t' }, 'schema.change')],
	['arbitrary DDL operation', sampleRequest({ ...create, operation: 'truncate' }, 'schema.change')],
	['DDL missing authorization', sampleRequest({ ...create, mode: 'apply' }, 'schema.change')],
	['DDL partial authorization', sampleRequest({ ...create, mode: 'apply', confirmed: true }, 'schema.change')],
	['DDL authorization on preview', sampleRequest({ ...change, mode: 'preview' }, 'schema.change')],
	['DDL partial authorization on preview', sampleRequest({ ...create, confirmed: true }, 'schema.change')],
	['unsafe DDL environment', sampleRequest({ ...change, environment: 'production' }, 'schema.change')],
	['invalid DDL type', sampleRequest({ ...create, columns: [{ ...column, type: 'custom' }] }, 'schema.change')],
	['oversized DDL column list', sampleRequest({ ...create, columns: Array(33).fill(column) }, 'schema.change')],
	['oversized DDL foreign key list', sampleRequest({ ...create, foreignKeys: Array(9).fill({ name: 'fk', columns: ['id'], referenceTable: 'r', referenceColumns: ['id'] }) }, 'schema.change')],
	['empty catalog filter', sampleRequest({ sessionId: 's_1', sessionGeneration: 1, limit: 1, filter: '' }, 'metadata.listObjects')],
	['oversized catalog filter', sampleRequest({ sessionId: 's_1', sessionGeneration: 1, limit: 1, filter: 'x'.repeat(129) }, 'metadata.listObjects')],
	['invalid object details flag', sampleRequest({ sessionId: 's_1', sessionGeneration: 1, object: { name: 't' }, details: 'true' }, 'metadata.describe')],
	['transaction without owner', sampleRequest({ ...executeRequest.params, transactionId: 'tx_1' }, 'query.execute')],
	['owner without transaction', sampleRequest({ ...executeRequest.params, ownerId: 'tab_1' }, 'query.execute')],
	['write without confirmation', sampleRequest({ ...owner, environment: 'test' }, 'write.begin')],
	['write to production', sampleRequest({ ...owner, environment: 'production', confirmed: true }, 'write.begin')],
	['write without transaction', sampleRequest({ ...owner, statements: [statement] }, 'write.apply')],
	['empty batch', sampleRequest({ ...transaction, statements: [] }, 'write.apply')],
	['oversized batch', sampleRequest({ ...transaction, statements: Array(101).fill(statement) }, 'write.apply')],
	['oversized statement', sampleRequest({ ...transaction, statements: [{ sql: 'x'.repeat(16385) }] }, 'write.apply')],
	['bad row expectation', sampleRequest({ ...transaction, statements: [{ ...statement, expectOne: 1 }] }, 'write.apply')],
	['named savepoint', sampleRequest({ ...transaction, action: 'create', name: 'arbitrary' }, 'write.savepoint')],
	['unconfirmed commit', sampleRequest({ ...transaction, confirmed: false }, 'transaction.commit')],
	['writable SQLite', sampleRequest({ driver: 'sqlite', path: '/dev/null', readOnly: false }, 'connection.open')],
	['begin supplies its own transaction id', sampleRequest(transaction, 'transaction.begin')],
	['commit without transaction', sampleRequest(owner, 'transaction.commit')],
	['rollback with SQL', sampleRequest({ ...transaction, sql: 'ROLLBACK' }, 'transaction.rollback')],
	['explain with user-supplied options', sampleRequest({ ...executeRequest.params, mode: 'explain', analyze: true }, 'query.execute')],
	['invalid binding', sampleRequest({ ...executeRequest.params, bindings: [{ type: 'raw', value: 'SQL' }] }, 'query.execute')],
	['oversized binding list', sampleRequest({ ...executeRequest.params, bindings: Array(65).fill({ type: 'text', value: '' }) }, 'query.execute')],
	['execute analyze', sampleRequest({ ...executeRequest.params, mode: 'analyze' }, 'query.execute')],
	['export to server path', sampleRequest({ ...exportParams, path: '/tmp/foo' }, 'result.export')],
	['bad export format', sampleRequest({ ...exportParams, format: 'sql' }, 'result.export')],
	['export without execution', sampleRequest({ ...exportParams, executionId: null }, 'result.export')],
	['writable MySQL', sampleRequest({ ...mysql, readOnly: false })],
	['invalid MySQL port', sampleRequest({ ...mysql, port: 0 })],
	['invalid MySQL TLS mode', sampleRequest({ ...mysql, sslMode: 'preferred' })],
	['MySQL missing database', sampleRequest({ ...mysql, database: '' })],
	['MySQL overlong user', sampleRequest({ ...mysql, user: 'x'.repeat(33) })],
	['MySQL path injection', sampleRequest({ ...mysql, path: '/tmp/mysql.sock' }, 'connection.open')],
	['writable PostgreSQL', sampleRequest({ ...postgres, readOnly: false })],
	['invalid PostgreSQL port', sampleRequest({ ...postgres, port: 65536 })],
	['unverified PostgreSQL TLS', sampleRequest({ ...postgres, sslMode: 'prefer' })],
	['driver field mixing', sampleRequest({ ...postgres, path: '/db.sqlite' })],
	['missing PostgreSQL user', sampleRequest({ ...postgres, user: '' })],
	['missing params', helloWithoutParams],
	['unexpected property', { ...helloRequest, nyalaDebug: true }],
	['invalid enum', { ...executeRequest, params: { ...executeRequest.params, mode: 'batch' } }]
];
for (const [label, broken] of brokenSamples) {
	check(collectErrors(broken, schema).length > 0, `negative control must fail schema validation: ${label}`);
}

// Cells are checked against `$defs/cell` directly, because the samples' own results carry only the
// cells their statements produce. The empty `bytes` cell is the erratum of 2026-11-03: an empty blob
// is `data: ""`, and it must stay distinguishable from `null` and an empty string.
for (const [label, cell, valid] of [
	['SQL NULL', { type: 'null' }, true],
	['empty text', { type: 'string', value: '' }, true],
	['empty blob', { type: 'bytes', encoding: 'base64', data: '' }, true],
	['one-byte blob', { type: 'bytes', encoding: 'base64', data: 'AA==' }, true],
	['bytes with an unknown encoding', { type: 'bytes', encoding: 'base64url', data: 'AA==' }, false],
	['bytes without data', { type: 'bytes', encoding: 'base64' }, false],
	['bytes with an extra field', { type: 'bytes', encoding: 'base64', data: '', note: 'x' }, false]
]) {
	const errors = collectErrors(cell, { $ref: '#/$defs/cell', $defs: schema.$defs });
	check(valid ? errors.length === 0 : errors.length > 0, `${label}: ${valid ? 'must be a valid cell' : 'must be rejected'} -> ${errors.join('; ')}`);
}

// ---- 3. Request/response pairing and per-method result validation ----
const isRequest = message => Object.hasOwn(message, 'method') && Object.hasOwn(message, 'id');
const isNotification = message => Object.hasOwn(message, 'method') && !Object.hasOwn(message, 'id');
const isSuccess = message => Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error');
const isFailure = message => Object.hasOwn(message, 'error');

const requests = new Map();
const responses = new Map();
const methodResultRefs = new Set(Object.keys(schema.$defs).filter(key => key.startsWith('method.') && key.endsWith('.result')).map(key => key.slice('method.'.length, -'.result'.length)));
const schemaMethods = new Set(Object.keys(schema.$defs).filter(key => key.startsWith('method.') && key.endsWith('.params')).map(key => key.slice('method.'.length, -'.params'.length)));

let requestCount = 0;
let notificationCount = 0;
let errorCount = 0;

for (const { index, value } of messages) {
	if (isRequest(value)) {
		requestCount++;
		check(!requests.has(value.id), `${CONFORMANCE_PATH}:${index} duplicate request id ${value.id}`);
		check(methodResultRefs.has(value.method), `${CONFORMANCE_PATH}:${index} method ${value.method} has no result schema`);
		requests.set(value.id, { method: value.method, index });
		continue;
	}

	if (isNotification(value)) {
		notificationCount++;
		continue;
	}

	const responseId = value.id;
	const request = requests.get(responseId);
	check(!!request, `${CONFORMANCE_PATH}:${index} response ${responseId} has no preceding request`);
	check(!responses.has(responseId), `${CONFORMANCE_PATH}:${index} duplicate response for ${responseId}`);
	responses.set(responseId, index);

	if (request && isSuccess(value)) {
		const resultSchema = schema.$defs[`method.${request.method}.result`];
		const errors = collectErrors(value.result, resultSchema, `${responseId}.result`);
		check(errors.length === 0, `${CONFORMANCE_PATH}:${index} result does not match ${request.method} schema -> ${errors.join('; ')}`);
	}
	if (isFailure(value)) {
		errorCount++;
	}
}

check(responses.size === requests.size, `every request must have exactly one response: ${requests.size} requests, ${responses.size} responses`);

// ---- 4. Notification sequence monotonicity ----
const lastSequence = new Map();
for (const { index, value } of messages) {
	if (isNotification(value) && value.method === 'query.stateChanged') {
		const { executionId, sequence } = value.params;
		const previous = lastSequence.get(executionId);
		check(previous === undefined || sequence > previous, `${CONFORMANCE_PATH}:${index} sequence for ${executionId} must strictly increase (${previous} -> ${sequence})`);
		lastSequence.set(executionId, sequence);
	}
}

// ---- 5. Error code registry ----
const errorCodes = readJson(ERROR_CODES_PATH);
const registryByKind = new Map(errorCodes.codes.map(entry => [entry.kind, entry]));
check(registryByKind.size === errorCodes.codes.length, 'error kinds must be unique');
check(new Set(errorCodes.codes.map(entry => entry.code)).size === errorCodes.codes.length, 'error codes must be unique');
for (const entry of errorCodes.codes) {
	const [min, max] = entry.layer === 'transport' ? errorCodes.reservedRange.jsonRpc : errorCodes.reservedRange.nyalaDomain;
	check(entry.code >= min && entry.code <= max, `error code ${entry.kind} (${entry.code}) is outside its declared range`);
}

for (const { index, value } of messages) {
	if (!isFailure(value)) {
		continue;
	}
	const { code, data } = value.error;
	const entry = registryByKind.get(data.kind);
	check(!!entry, `${CONFORMANCE_PATH}:${index} error kind ${data.kind} is not registered`);
	if (entry) {
		check(entry.code === code, `${CONFORMANCE_PATH}:${index} error kind ${data.kind} must use code ${entry.code}, got ${code}`);
		check(entry.retryable === data.retryable, `${CONFORMANCE_PATH}:${index} error kind ${data.kind} retryable flag must match registry (${entry.retryable})`);
	}
}

// ---- 6. Contract doc and schema drift guard ----
const readme = readFileSync(CONTRACT_README_PATH, 'utf8');
const documentedMethods = new Set([...readme.matchAll(/`((?:runtime|connection|metadata|query|result|transaction|write|schema)\.[a-zA-Z]+)`/g)].map(match => match[1]));
const implementedMethods = schemaMethods;
for (const method of implementedMethods) {
	check(documentedMethods.has(method), `${CONTRACT_README_PATH} must document ${method}`);
}
for (const method of documentedMethods) {
	check(implementedMethods.has(method), `${CONTRACT_README_PATH} documents ${method} but the schema does not define it`);
}

// ---- Report ----
if (failures.length > 0) {
	console.error(`nyala rpc contract validation FAILED (${failures.length}):`);
	for (const failure of failures) {
		console.error(`  - ${failure}`);
	}
	process.exit(1);
}

console.log('nyala rpc contract v1.8: OK');
console.log(`  frames: ${sampleTexts.length} (byte-wise + glued decoding, half/zero/oversize rejection)`);
console.log(`  envelope schema: ${Object.keys(schema.$defs).length} definitions, ${requestCount} requests / ${notificationCount} notifications / ${errorCount} error responses`);
console.log(`  methods: ${implementedMethods.size} implemented, ${documentedMethods.size} documented`);
console.log(`  error kinds: ${registryByKind.size} registered`);
