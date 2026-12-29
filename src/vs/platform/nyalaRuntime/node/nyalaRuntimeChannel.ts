/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The main-process half of the renderer bridge (ADR 0006). It answers only the commands in
// `NYALA_RUNTIME_COMMANDS`, validates their parameters against the v1 method schemas, and forwards
// them to the runtime process of the window that asked. The IPC server hands the channel the
// renderer's own context (`window:<id>`), so a renderer can never address another window's
// runtime (ADR 0004 section 3).
//
// Results are returned as values, not thrown: a structured runtime error (`kind`, `code`,
// `retryable`) has to survive the IPC boundary intact, because the UI branches on the kind.

import { Event } from '../../../base/common/event.js';
import { CancellationToken } from '../../../base/common/cancellation.js';
import { IServerChannel } from '../../../base/parts/ipc/common/ipc.js';
import { ILogger } from '../../log/common/log.js';
import { INyalaSchemaChangeParams, INyalaSchemaChangeResult, INyalaTransactionCommitParams, INyalaWriteApplyParams, INyalaWriteBeginParams, INyalaWriteSavepointParams, NYALA_ERROR_KINDS } from '../common/nyalaRuntimeContract.generated.js';
import { INyalaQueryStateChangedEvent, INyalaRuntimeCallResult, INyalaRuntimeState, NYALA_QUERY_FEATURES, NyalaRuntimeCommand, NyalaRuntimeEvent } from '../common/nyalaRuntimeIpc.js';
import { INyalaRuntimeErrorObject, isNyalaRequestId, NyalaRuntimeError } from '../common/nyalaRuntimeProtocol.js';
import { asRuntimeError, cancelParams, connectionParams, describeParams, executeParams, executionRef, exportParams, fetchPageParams, INyalaSessionRef, isNyalaSchemaSql, listObjectsParams, NyalaRequestError, resultRef, schemaChangeParams, sessionRef, transactionParams, writeApplyParams, writeBeginParams, writeSavepointParams } from '../common/nyalaRuntimeRequest.js';
import { NyalaRuntimeSupervisor, NyalaRuntimeSupervisorState } from './nyalaRuntimeSupervisor.js';
import { ConfirmNyalaWrite, INyalaWriteLease, NyalaWriteGuard } from './nyalaWriteGuard.js';

/** What the channel needs from the handler that owns the supervisors. */
export interface INyalaRuntimeSupervisors {
	/** The supervisor of the window whose renderer sent the request, once it exists. */
	get(windowId: number): NyalaRuntimeSupervisor | undefined;
}

/** Reads the window id out of the IPC client context (`window:<id>`). */
export function windowIdFromContext(context: unknown): number | undefined {
	if (typeof context !== 'string') {
		return undefined;
	}
	const match = /^window:(\d+)$/.exec(context);
	return match ? Number(match[1]) : undefined;
}

/** The runtime state of one window, as the renderer sees it. */
export function runtimeStateOf(supervisor: NyalaRuntimeSupervisor | undefined): INyalaRuntimeState {
	if (!supervisor) {
		return { generation: 0, status: 'idle' };
	}
	const state = supervisor.state;
	switch (state.type) {
		case 'ready': {
			const supportsQueries = NYALA_QUERY_FEATURES.every(feature => state.features.includes(feature));
			const supportsTransactions = supportsQueries && state.features.includes('transaction');
			const supportsWrites = supportsTransactions && state.features.includes('write');
			const supportsPostgreSQL = supportsQueries && state.features.includes('postgresql');
			const supportsMySQL = supportsQueries && state.features.includes('mysql');
			const supportsMySQLTools = supportsMySQL && state.features.includes('mysql.tools');
			const supportsTools = supportsPostgreSQL || supportsMySQLTools;
			return {
				generation: state.generation,
				status: 'ready',
				...(supportsPostgreSQL ? { supportsPostgreSQL } : {}),
				...(supportsMySQL ? { supportsMySQL } : {}),
				...(supportsTransactions ? { supportsTransactions } : {}),
				...(supportsWrites ? { supportsWrites } : {}),
				...(supportsWrites && state.features.includes('schemaChange') ? { supportsSchemaChanges: true } : {}),
				...(supportsMySQLTools ? { supportsMySQLTools } : {}),
				...(state.features.includes('query.bind') ? { supportsBindings: true } : {}),
				...(supportsTools && state.features.includes('query.explain') ? { supportsExplain: true } : {}),
				...(supportsTools && state.features.includes('result.export') ? { supportsResultExport: true } : {}),
			};
		}
		case 'starting':
			return { generation: state.generation, status: 'starting' };
		case 'restarting':
			return { generation: supervisor.generation, status: 'restarting', reason: state.reason };
		case 'failed':
			return { generation: supervisor.generation, status: 'failed', reason: state.reason };
		case 'stopped':
			return { generation: supervisor.generation, status: 'stopped' };
		default:
			return { generation: supervisor.generation, status: 'idle' };
	}
}

/** Turns whatever the runtime rejected with into the wire shape. */
function toWireError(error: unknown): INyalaRuntimeErrorObject {
	const runtimeError = asRuntimeError(error);
	if (runtimeError) {
		// Error.message is non-enumerable. Materialize it before JSON IPC so
		// the tree can explain e.g. authentication failures without safeDetail.
		return { code: runtimeError.code, message: runtimeError.message, data: { ...runtimeError.data } };
	}
	return {
		code: -32603,
		message: 'The Nyala runtime could not be reached',
		data: { kind: 'INTERNAL', retryable: false },
	};
}

/** No driver text or extra properties from a failed write cross the IPC bridge. */
function sanitizedWriteError(error: unknown): INyalaRuntimeErrorObject {
	const wire = asRuntimeError(error);
	const spec = Object.values(NYALA_ERROR_KINDS).find(entry => entry.kind === wire?.data.kind && entry.code === wire.code) ?? NYALA_ERROR_KINDS.INTERNAL;
	const rollback = wire?.data.executionRollback;
	return {
		code: spec.code, message: 'Write request failed',
		data: { kind: spec.kind, retryable: false, ...(rollback === 'rolled_back' || rollback === 'unknown' ? { executionRollback: rollback } : {}) },
	};
}

/**
 * One channel for every window. All state an instance keeps is per window, and the window is
 * taken from the IPC context of each call, never from the request body.
 */
export class NyalaRuntimeChannel implements IServerChannel<string> {

	/** A fresh ready state object is created at every restart. Old authorizations die with it. */
	private readonly writeGuards = new WeakMap<NyalaRuntimeSupervisorState, NyalaWriteGuard>();

	constructor(
		private readonly supervisors: INyalaRuntimeSupervisors,
		private readonly logService: ILogger,
		private readonly confirmWrite: ConfirmNyalaWrite = async () => false,
	) { }

	/** The handler passes the logger it created for the runtime. */
	static withLogger(supervisors: INyalaRuntimeSupervisors, logger: ILogger, confirmWrite: ConfirmNyalaWrite): NyalaRuntimeChannel {
		return new NyalaRuntimeChannel(supervisors, logger, confirmWrite);
	}

	async call<T>(context: string, command: string, params?: object, cancellationToken?: CancellationToken): Promise<T> {
		const windowId = windowIdFromContext(context);
		if (windowId === undefined) {
			throw new Error(`Nyala runtime channel: unknown client context ${String(context)}`);
		}
		if (command === NyalaRuntimeCommand.GetRuntimeState) {
			const state = runtimeStateOf(this.supervisors.get(windowId));
			const result: INyalaRuntimeCallResult<INyalaRuntimeState> = { ok: true, runtimeGeneration: state.generation, result: state };
			return result as T;
		}
		const method = NYALA_RUNTIME_METHODS.get(command as NyalaRuntimeCommand);
		if (!method) {
			// Not a whitelisted command: refuse it instead of forwarding an arbitrary method.
			throw new Error(`Nyala runtime channel: command ${command} is not allowed`);
		}
		const supervisor = this.supervisors.get(windowId);
		const generation = supervisor?.generation ?? 0;
		let validated: object;
		let guard: NyalaWriteGuard | undefined;
		let lease: INyalaWriteLease | undefined;
		try {
			validated = validate(command as NyalaRuntimeCommand, params, generation);
			const runtime = runtimeStateOf(supervisor);
			const { driver, mode } = validated as { driver?: string; mode?: string };
			const write = command === NyalaRuntimeCommand.WriteBegin || command === NyalaRuntimeCommand.WriteApply
				|| command === NyalaRuntimeCommand.WriteSavepoint || Object.hasOwn(validated, 'confirmed');
			const needsBindings = Object.hasOwn(validated, 'bindings')
				|| (command === NyalaRuntimeCommand.WriteApply && (validated as INyalaWriteApplyParams).statements.some(statement => statement.bindings));
			if ((driver === 'mysql' && !runtime.supportsMySQL)
				|| (driver === 'postgresql' && !runtime.supportsPostgreSQL)
				|| (Object.hasOwn(validated, 'ownerId') && !runtime.supportsTransactions)
				|| (needsBindings && !runtime.supportsBindings)
				|| (write && !runtime.supportsWrites)
				|| (command === NyalaRuntimeCommand.SchemaChange && !runtime.supportsSchemaChanges)
				|| (mode === 'explain' && !runtime.supportsExplain)
				|| (command === NyalaRuntimeCommand.ResultExport && !runtime.supportsResultExport)) {
				throw new NyalaRuntimeError({
					code: -32011, message: 'Database capability is unavailable',
					data: { kind: 'PROTOCOL_MISMATCH', retryable: false, safeDetail: 'This database capability was not negotiated for this runtime.' },
				});
			}
			if (supervisor && runtime.supportsWrites) {
				const state = supervisor.state;
				guard = this.writeGuards.get(state);
				if (!guard) {
					guard = new NyalaWriteGuard();
					this.writeGuards.set(state, guard);
				}
				const valid = () => !cancellationToken?.isCancellationRequested && this.supervisors.get(windowId) === supervisor && supervisor.state === state;
				if (command === NyalaRuntimeCommand.CloseConnection) {
					guard.closed(validated as INyalaSessionRef);
				} else if (command === NyalaRuntimeCommand.SchemaChange) {
					lease = await guard.acquireSchema(validated as INyalaSchemaChangeParams, async request => {
						const preview = await supervisor.request(method, request);
						if (checkResultShape(NyalaRuntimeCommand.SchemaChange, preview, request)) {
							throw new NyalaRequestError('invalid runtime schema preview');
						}
						return preview as INyalaSchemaChangeResult;
					}, this.confirmWrite, windowId, valid);
				} else if (write || command === NyalaRuntimeCommand.TransactionCommit || command === NyalaRuntimeCommand.TransactionRollback) {
					lease = await guard.acquire(command, validated as INyalaWriteBeginParams | INyalaTransactionCommitParams, this.confirmWrite, windowId, valid);
				}
				lease?.check();
			}
		} catch (error) {
			lease?.release();
			// No mutation left Main. Only a read-only schema preview may already have run.
			const wire = command === NyalaRuntimeCommand.SchemaChange ? sanitizedWriteError(error) : toWireError(error);
			const result: INyalaRuntimeCallResult = { ok: false, runtimeGeneration: generation, error: wire, sent: false, answered: false };
			return result as T;
		}
		if (!supervisor) {
			const result: INyalaRuntimeCallResult = {
				ok: false,
				runtimeGeneration: 0,
				error: { code: -32012, message: 'The Nyala runtime is not available', data: { kind: 'RUNTIME_LOST', retryable: true, safeDetail: 'no runtime has been started for this window' } },
				sent: false,
				answered: false,
			};
			return result as T;
		}
		try {
			const result = await supervisor.request(method, validated);
			// A malformed answer is a failed *call*, not a statement about the SQL: the runtime may
			// have run it. The caller turns this into `unknown`, never into "it did not run".
			const shapeError = checkResultShape(command as NyalaRuntimeCommand, result, validated, lease?.implicitCommit);
			if (shapeError) {
				this.logService.trace(`Nyala runtime: ${command} answered with an unexpected shape for window ${windowId}`);
				// The runtime answered, but the answer is unusable: the request definitely left the
				// bridge, so the caller must not conclude that nothing ran.
				const malformed: INyalaRuntimeCallResult = {
					ok: false,
					runtimeGeneration: generation,
					error: { code: -32603, message: 'The Nyala runtime answered with an unexpected shape', data: { kind: 'INTERNAL', retryable: false, safeDetail: shapeError } },
					sent: true,
					answered: false,
				};
				return malformed as T;
			}
			if (command === NyalaRuntimeCommand.OpenConnection) {
				guard?.opened(result as INyalaSessionRef, validated);
			}
			lease?.accepted?.((result as { transactionId: string }).transactionId);
			const success: INyalaRuntimeCallResult = { ok: true, runtimeGeneration: generation, result };
			return success as T;
		} catch (error) {
			this.logService.trace(`Nyala runtime: ${command} failed for window ${windowId}`);
			// A transport failure (RUNTIME_LOST/PROTOCOL_MISMATCH) means there is no usable answer;
			// a structured domain error is the runtime's own reply, so nothing ran for a request
			// that failed before its statement was prepared.
			const wire = lease ? sanitizedWriteError(error) : toWireError(error);
			const answered = wire.data.kind !== 'INTERNAL' && wire.data.kind !== 'RUNTIME_LOST' && wire.data.kind !== 'PROTOCOL_MISMATCH' && wire.data.kind !== 'PARSE_ERROR';
			const failure: INyalaRuntimeCallResult = { ok: false, runtimeGeneration: generation, error: wire, sent: true, answered };
			return failure as T;
		} finally {
			lease?.release();
		}
	}

	listen<T>(context: string, event: string): Event<T> {
		const windowId = windowIdFromContext(context);
		const supervisor = windowId === undefined ? undefined : this.supervisors.get(windowId);
		if (!supervisor) {
			// An event nobody will fire; the renderer polls through `getRuntimeState` if the
			// generation was not announced (for example before this window had a supervisor).
			return Event.None as Event<T>;
		}
		if (event === NyalaRuntimeEvent.QueryStateChanged) {
			return this.queryStateEvents(supervisor) as Event<T>;
		}
		if (event !== NyalaRuntimeEvent.RuntimeStateChanged) {
			return Event.None as Event<T>;
		}
		return Event.map(supervisor.onDidChangeState, () => runtimeStateOf(supervisor)) as Event<T>;
	}

	/**
	 * Relays `query.stateChanged` with the generation of the live process at the moment it arrived.
	 * A listener that already moved to a newer generation drops it: an execution id of a dead
	 * process must never be applied to the run that replaced it.
	 */
	private queryStateEvents(supervisor: NyalaRuntimeSupervisor): Event<INyalaQueryStateChangedEvent> {
		return Event.filter(Event.map(supervisor.onDidNotify, notification => queryStateEvent(notification, supervisor.generation)), event => event !== undefined) as Event<INyalaQueryStateChangedEvent>;
	}
}

/** The v1 method behind every allowed command. */
export const NYALA_RUNTIME_METHODS: ReadonlyMap<string, string> = new Map([
	[NyalaRuntimeCommand.TestConnection, 'connection.test'],
	[NyalaRuntimeCommand.OpenConnection, 'connection.open'],
	[NyalaRuntimeCommand.CloseConnection, 'connection.close'],
	[NyalaRuntimeCommand.ListObjects, 'metadata.listObjects'],
	[NyalaRuntimeCommand.DescribeObject, 'metadata.describe'],
	[NyalaRuntimeCommand.SchemaChange, 'schema.change'],
	[NyalaRuntimeCommand.WriteBegin, 'write.begin'],
	[NyalaRuntimeCommand.WriteApply, 'write.apply'],
	[NyalaRuntimeCommand.WriteSavepoint, 'write.savepoint'],
	[NyalaRuntimeCommand.TransactionBegin, 'transaction.begin'],
	[NyalaRuntimeCommand.TransactionCommit, 'transaction.commit'],
	[NyalaRuntimeCommand.TransactionRollback, 'transaction.rollback'],
	[NyalaRuntimeCommand.QueryExecute, 'query.execute'],
	[NyalaRuntimeCommand.QueryCancel, 'query.cancel'],
	[NyalaRuntimeCommand.QueryGetState, 'query.getState'],
	[NyalaRuntimeCommand.ResultFetchPage, 'result.fetchPage'],
	[NyalaRuntimeCommand.ResultExport, 'result.export'],
	[NyalaRuntimeCommand.ResultRelease, 'result.release'],
]);

/** A session id can outlive its runtime only in stale renderer state. Never send that id to a replacement process. */
function currentRequest(params: unknown, generation: number): object {
	if (!params || typeof params !== 'object' || Array.isArray(params)) {
		throw new NyalaRequestError('invalid session request');
	}
	const { runtimeGeneration, ...request } = params as { runtimeGeneration?: number };
	if (generation < 1 || runtimeGeneration !== generation) {
		throw new NyalaRequestError('the request belongs to another runtime generation');
	}
	return request;
}

function validate(command: NyalaRuntimeCommand, params: unknown, generation: number): object {
	try {
		switch (command) {
			case NyalaRuntimeCommand.TestConnection:
			case NyalaRuntimeCommand.OpenConnection:
				return connectionParams(params);
			case NyalaRuntimeCommand.CloseConnection:
				return sessionRef(params);
			case NyalaRuntimeCommand.ListObjects:
				return listObjectsParams(params);
			case NyalaRuntimeCommand.DescribeObject:
				return describeParams(params);
			case NyalaRuntimeCommand.TransactionBegin:
				return transactionParams(currentRequest(params, generation), 'begin');
			case NyalaRuntimeCommand.SchemaChange:
				return schemaChangeParams(currentRequest(params, generation));
			case NyalaRuntimeCommand.WriteBegin:
				return writeBeginParams(currentRequest(params, generation));
			case NyalaRuntimeCommand.WriteApply:
				return writeApplyParams(currentRequest(params, generation));
			case NyalaRuntimeCommand.WriteSavepoint:
				return writeSavepointParams(currentRequest(params, generation));
			case NyalaRuntimeCommand.TransactionCommit:
				return transactionParams(currentRequest(params, generation), 'commit');
			case NyalaRuntimeCommand.TransactionRollback:
				return transactionParams(currentRequest(params, generation), 'finish');
			case NyalaRuntimeCommand.QueryExecute: {
				const execution = executeParams(params);
				if (execution.transactionId) {
					currentRequest(params, generation);
				}
				return execution;
			}
			case NyalaRuntimeCommand.QueryCancel:
				return cancelParams(params);
			case NyalaRuntimeCommand.QueryGetState:
				return executionRef(params);
			case NyalaRuntimeCommand.ResultFetchPage:
				return fetchPageParams(params);
			case NyalaRuntimeCommand.ResultExport:
				return exportParams(currentRequest(params, generation));
			case NyalaRuntimeCommand.ResultRelease:
				return resultRef(params);
			default:
				throw new NyalaRequestError(`command ${command} is not allowed`);
		}
	} catch (error) {
		if (error instanceof NyalaRequestError) {
			throw new NyalaRuntimeError({
				code: -32602,
				message: 'Invalid Nyala request',
				data: { kind: 'INVALID_PARAMS', retryable: false, safeDetail: error.safeDetail },
			});
		}
		throw error;
	}
}

/**
 * Turns one notification into the renderer event, or `undefined` for anything else. The shape is
 * checked here so a malformed notification never reaches the execution service, where it could be
 * mistaken for a real state transition.
 */
export function queryStateEvent(notification: { readonly method: string; readonly params: object }, runtimeGeneration: number): INyalaQueryStateChangedEvent | undefined {
	if (notification.method !== 'query.stateChanged') {
		return undefined;
	}
	const params = notification.params as Record<string, unknown>;
	if (typeof params !== 'object' || params === null || Array.isArray(params)) {
		return undefined;
	}
	if (typeof params.executionId !== 'string' || !BRIDGE_ID_PATTERN.test(params.executionId)) {
		return undefined;
	}
	if (typeof params.sequence !== 'number' || !Number.isSafeInteger(params.sequence) || params.sequence < 2) {
		return undefined;
	}
	if (!isExecutionState(params.state)) {
		return undefined;
	}
	const event: { runtimeGeneration: number; executionId: string; sequence: number; state: INyalaQueryStateChangedEvent['state']; resultIds?: readonly string[]; elapsedMs?: number; error?: INyalaQueryStateChangedEvent['error'] } = {
		runtimeGeneration,
		executionId: params.executionId,
		sequence: params.sequence,
		state: params.state,
	};
	if (params.resultIds !== undefined) {
		if (!Array.isArray(params.resultIds) || !params.resultIds.every(id => typeof id === 'string' && BRIDGE_ID_PATTERN.test(id))) {
			return undefined;
		}
		event.resultIds = [...params.resultIds as string[]];
	}
	if (params.elapsedMs !== undefined) {
		if (typeof params.elapsedMs !== 'number' || !Number.isSafeInteger(params.elapsedMs) || params.elapsedMs < 0) {
			return undefined;
		}
		event.elapsedMs = params.elapsedMs;
	}
	if (params.error !== undefined && params.error !== null) {
		const error = asRuntimeError(params.error);
		if (!error) {
			return undefined;
		}
		event.error = error;
	}
	return event;
}

/** Mirrors the contract id pattern the request validators use; kept local so the channel does not re-export it. */
const BRIDGE_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

const EXECUTION_STATES = new Set(['queued', 'running', 'streaming', 'completed', 'failed', 'cancel_requested', 'cancelled', 'unknown']);

function isExecutionState(value: unknown): value is INyalaQueryStateChangedEvent['state'] {
	return typeof value === 'string' && EXECUTION_STATES.has(value);
}

function catalogText(value: unknown, max: number, allowEmpty = true): value is string {
	return typeof value === 'string' && (allowEmpty || value.length > 0) &&
		(value.length <= max || (value.length <= 2 * max && Array.from(value).length <= max));
}

function validObjectDetails(value: unknown): boolean {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return false;
	}
	const data = value as Record<string, unknown>;
	const count = (n: unknown) => typeof n === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(n);
	const definition = (item: unknown) => {
		if (!item || typeof item !== 'object' || Array.isArray(item)) {
			return false;
		}
		const entry = item as Record<string, unknown>;
		return catalogText(entry.name, 8192) && catalogText(entry.definition, 262144, false);
	};
	return (data.comment === undefined || catalogText(data.comment, 8192)) &&
		(data.ddl === undefined ? data.ddlSource === undefined : catalogText(data.ddl, 262144, false) && (data.ddlSource === 'original' || data.ddlSource === 'reconstructed')) &&
		(data.rowCount === undefined ? data.estimated === undefined : count(data.rowCount) && typeof data.estimated === 'boolean') &&
		(data.sizeBytes === undefined || count(data.sizeBytes)) &&
		Array.isArray(data.indexes) && data.indexes.length <= 1024 &&
		data.indexes.every(entry => definition(entry) && typeof entry.unique === 'boolean') &&
		Array.isArray(data.constraints) && data.constraints.length <= 1024 &&
		data.constraints.every(entry => definition(entry) && ['primary', 'foreign', 'unique', 'check', 'exclude'].includes(entry.kind));
}

/**
 * Checks an answer against the v1 schema before it reaches the renderer. Only the fields the
 * workbench reads are validated; anything extra is left to the runtime, which owns the contract.
 * Returns a safe description of the problem, or `undefined` when the answer is usable.
 */
export function checkResultShape(command: NyalaRuntimeCommand, result: unknown, params: object, implicitCommit?: boolean): string | undefined {
	if (typeof result !== 'object' || result === null || Array.isArray(result)) {
		return 'the reply is not an object';
	}
	const answer = result as Record<string, unknown>;
	switch (command) {
		case NyalaRuntimeCommand.TestConnection:
			return answer.ok === true && typeof answer.elapsedMs === 'number' && Number.isSafeInteger(answer.elapsedMs) && answer.elapsedMs >= 0 ? undefined : 'invalid connection test result';
		case NyalaRuntimeCommand.OpenConnection: {
			const caps = answer.capabilities as Record<string, unknown> | undefined;
			if (typeof answer.sessionId !== 'string' || !BRIDGE_ID_PATTERN.test(answer.sessionId) || typeof answer.sessionGeneration !== 'number' || !Number.isSafeInteger(answer.sessionGeneration) || answer.sessionGeneration < 1) {
				return 'invalid session identity';
			}
			return caps && caps.driver === (params as { driver?: string }).driver && caps.readOnly === true && caps.supportsMetadata === true ? undefined : 'unexpected connection capabilities';
		}
		case NyalaRuntimeCommand.ListObjects: {
			const request = params as { limit: number; kinds?: string[]; schema?: string };
			if (!Array.isArray(answer.objects) || answer.objects.length > request.limit || typeof answer.hasMore !== 'boolean' ||
				(answer.hasMore ? typeof answer.nextCursor !== 'string' || !answer.nextCursor || !answer.objects.length : answer.nextCursor !== null)) {
				return 'invalid metadata page';
			}
			for (const item of answer.objects) {
				if (!item || typeof item.name !== 'string' || !item.name || !['schema', 'table', 'view', 'index'].includes(item.kind) ||
					(request.kinds && !request.kinds.includes(item.kind)) || (request.schema !== undefined && item.schema !== request.schema)) {
					return 'unexpected metadata object';
				}
			}
			return undefined;
		}
		case NyalaRuntimeCommand.DescribeObject: {
			const detailed = (params as { details?: boolean }).details === true;
			if (detailed ? !validObjectDetails(answer.details) : answer.details !== undefined) {
				return 'unexpected or malformed object details';
			}
			return Array.isArray(answer.columns) && answer.columns.length <= 4096 && answer.columns.every(column => column && Number.isSafeInteger(column.ordinal) && column.ordinal >= 0 &&
				typeof column.name === 'string' && typeof column.nativeType === 'string' && typeof column.nullable === 'boolean' &&
				(column.primaryKey === undefined || typeof column.primaryKey === 'boolean') &&
				(column.defaultValue === undefined || (detailed && catalogText(column.defaultValue, 262144))) &&
				(column.comment === undefined || (detailed && catalogText(column.comment, 8192)))) ? undefined : 'invalid column metadata';
		}
		case NyalaRuntimeCommand.SchemaChange: {
			const request = params as INyalaSchemaChangeParams;
			const destructive = ['renameTable', 'renameColumn', 'changeColumn', 'dropColumn', 'dropTable',
				'dropView', 'dropIndex', 'dropForeignKey', 'replaceView'].includes(request.operation);
			return Object.keys(answer).length === 4 && isNyalaSchemaSql(answer.sql) && answer.destructive === destructive
				&& typeof answer.implicitCommit === 'boolean' && (implicitCommit === undefined || implicitCommit === answer.implicitCommit)
				&& (request.mode === 'preview' ? answer.state === 'preview' : answer.state === 'applied' && answer.sql === request.expectedSql)
				? undefined : 'invalid schema change response';
		}
		case NyalaRuntimeCommand.WriteApply: {
			const request = params as INyalaWriteApplyParams;
			return Object.keys(answer).length === 3 && answer.transactionId === request.transactionId && isNyalaRequestId(answer.transactionId)
				&& answer.statementCount === request.statements.length && typeof answer.affectedRows === 'number'
				&& Number.isSafeInteger(answer.affectedRows) && answer.affectedRows >= 0 && answer.affectedRows <= 10000
				&& (!request.statements.every(statement => statement.expectOne) || answer.affectedRows === answer.statementCount)
				? undefined : 'invalid write acknowledgement';
		}
		case NyalaRuntimeCommand.WriteSavepoint: {
			const request = params as INyalaWriteSavepointParams;
			return Object.keys(answer).length === 2 && answer.transactionId === request.transactionId && isNyalaRequestId(answer.transactionId)
				&& answer.active === (request.action !== 'release') ? undefined : 'invalid savepoint acknowledgement';
		}
		case NyalaRuntimeCommand.WriteBegin:
		case NyalaRuntimeCommand.TransactionBegin:
		case NyalaRuntimeCommand.TransactionCommit:
		case NyalaRuntimeCommand.TransactionRollback: {
			const begin = command === NyalaRuntimeCommand.TransactionBegin || command === NyalaRuntimeCommand.WriteBegin;
			const expected = begin ? 'active' : command === NyalaRuntimeCommand.TransactionCommit ? 'committed' : 'rolledBack';
			return answer.state === expected && isNyalaRequestId(answer.transactionId) && Object.keys(answer).length === 2
				&& (begin || answer.transactionId === (params as { transactionId: string }).transactionId)
				? undefined : 'invalid transaction acknowledgement';
		}
		case NyalaRuntimeCommand.QueryExecute: {
			if (typeof answer.executionId !== 'string' || !BRIDGE_ID_PATTERN.test(answer.executionId)) {
				return 'executionId is not a contract id';
			}
			if (!isExecutionState(answer.state)) {
				return 'state is not a contract state';
			}
			if (typeof answer.sequence !== 'number' || !Number.isSafeInteger(answer.sequence) || answer.sequence < 1) {
				return 'sequence is not a positive integer';
			}
			return undefined;
		}
		case NyalaRuntimeCommand.QueryGetState: {
			if (typeof answer.executionId !== 'string' || !BRIDGE_ID_PATTERN.test(answer.executionId)) {
				return 'executionId is not a contract id';
			}
			if (!isExecutionState(answer.state)) {
				return 'state is not a contract state';
			}
			if (typeof answer.sequence !== 'number' || !Number.isSafeInteger(answer.sequence) || answer.sequence < 1) {
				return 'sequence is not a positive integer';
			}
			if (answer.resultIds !== undefined && (!Array.isArray(answer.resultIds) || !answer.resultIds.every(id => typeof id === 'string' && BRIDGE_ID_PATTERN.test(id)))) {
				return 'resultIds is not a list of contract ids';
			}
			return undefined;
		}
		case NyalaRuntimeCommand.QueryCancel: {
			if (typeof answer.accepted !== 'boolean') {
				return 'accepted is not a boolean';
			}
			if (!isExecutionState(answer.state)) {
				return 'state is not a contract state';
			}
			return undefined;
		}
		case NyalaRuntimeCommand.ResultFetchPage: {
			if (!Array.isArray(answer.columns) || !Array.isArray(answer.rows)) {
				return 'columns and rows must be arrays';
			}
			const limit = (params as { limit?: number }).limit;
			if (typeof limit === 'number' && answer.rows.length > limit) {
				return 'the reply carries more rows than were asked for';
			}
			if (typeof answer.hasMore !== 'boolean') {
				return 'hasMore is not a boolean';
			}
			if (answer.nextCursor !== null && typeof answer.nextCursor !== 'string') {
				return 'nextCursor is neither a string nor null';
			}
			return undefined;
		}
		case NyalaRuntimeCommand.ResultExport: {
			const { text, rowCount, hasMore, nextCursor } = answer;
			if (typeof text !== 'string' || !text || new TextEncoder().encode(text).byteLength > 256 * 1024
				|| typeof rowCount !== 'number' || !Number.isSafeInteger(rowCount) || rowCount < 0 || rowCount > 10000
				|| typeof hasMore !== 'boolean' || (hasMore
					? typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 512 || nextCursor === (params as { cursor?: string }).cursor
					: nextCursor !== null)) {
				return 'invalid export fragment';
			}
			return undefined;
		}
		case NyalaRuntimeCommand.ResultRelease: {
			if (typeof answer.released !== 'boolean') {
				return 'released is not a boolean';
			}
			return undefined;
		}
		default:
			return undefined;
	}
}
