/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { disposableTimeout, raceCancellationError } from '../../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../../base/common/errors.js';
import { Event } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { localize } from '../../../../../nls.js';
import { INyalaConnectionTarget } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeRequest.js';
import { INyalaQueryBinding, INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { isTerminalState } from '../../query/common/nyalaQueryExecution.js';
import { INyalaQueryExecutionService, INyalaResultLease, INyalaRunOptions } from '../../query/common/nyalaQueryExecutionService.js';
import type { INyalaQueryResultsState } from '../../query/common/nyalaQueryResultsService.js';
import { INyalaObjectLocation, NYALA_PREVIEW_PREFIX, qualifiedName, quoteIdentifier, sameSession } from './nyalaCatalog.js';
import { filteredStatement, INyalaFilterScope } from './nyalaTableFilter.js';

const defaultPageSize = 100;

function previewName(table: Pick<INyalaObjectLocation, 'name' | 'schema'>, driver: INyalaConnectionTarget['driver']): string {
	if (driver !== 'sqlite' && !table.schema) {
		throw new Error(localize('nyala.preview.invalid', "The requested page or schema is invalid."));
	}
	return qualifiedName(table.name, table.schema, driver);
}

/** OFFSET is an internal bounded integer. All identifiers come from the original catalog, quoted separately. */
export function previewQuery(table: Pick<INyalaObjectLocation, 'name' | 'schema'>, keys: readonly string[], driver: INyalaConnectionTarget['driver'], offset: number, pageSize = defaultPageSize): string {
	const order = keys.length ? ' ORDER BY ' + keys.map(key => quoteIdentifier(key, driver)).join(', ') : '';
	return `SELECT * FROM ${previewName(table, driver)}${order}${pageClause(offset, pageSize)}`;
}

function pageClause(offset: number, pageSize: number): string {
	if (![25, 50, 100].includes(pageSize) || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + pageSize)) {
		throw new Error(localize('nyala.preview.invalid', "The requested page or schema is invalid."));
	}
	return ` LIMIT ${pageSize + 1} OFFSET ${offset}`;
}

interface IObjectResult {
	readonly queryId: string;
	readonly binding: INyalaQueryBinding;
	readonly lease: INyalaResultLease;
	readonly elapsedMs: number | undefined;
	readonly token: CancellationToken;
}

/**
 * Share the same isolated, history-free read for previews, counts and complete table exports. The normal query service enforces read-only,
 * transaction ownership and generation checks. Releasing the context also cancels an
 * outstanding execution, including a late acknowledgement with a previously unknown ID.
 */
export async function withObjectResult<T>(
	contexts: INyalaQueryContextService, executions: INyalaQueryExecutionService, table: INyalaObjectLocation,
	token: CancellationToken, statement: (driver: INyalaConnectionTarget['driver']) => { readonly sql: string; readonly bindings?: INyalaRunOptions['bindings'] },
	consume: (result: IObjectResult) => Promise<T>, deadline = 40_000,
): Promise<T> {
	if (token.isCancellationRequested) {
		throw new CancellationError();
	}
	const queryId = NYALA_PREVIEW_PREFIX + generateUuid();
	const context = contexts.create(queryId);
	const store = new DisposableStore();
	const request = store.add(new CancellationTokenSource(token));
	let timedOut = false;
	disposableTimeout(() => {
		timedOut = true;
		request.cancel();
	}, deadline, store);
	try {
		// The restoration policy can only adopt an already open session, never reconnect.
		const bound = await raceCancellationError(contexts.bind(context, table.handle.profileId, 'restore'), request.token);
		if (!bound.ok || !sameSession(table.handle, bound.binding)) {
			throw new Error(localize('nyala.preview.stale', "The original session is no longer available. Open the object again."));
		}
		if (!context.readOnly || context.transactionState !== 'idle') {
			throw new Error(localize('nyala.preview.readOnly', "Use a read-only connection to preview data."));
		}
		const binding = bound.binding;
		// A transaction, rebind or disconnection invalidates every outstanding page.
		store.add(context.onDidChangeBinding(() => request.cancel()));
		const assertBound = () => {
			if (request.token.isCancellationRequested || context.binding !== binding) {
				throw new CancellationError();
			}
		};
		assertBound();
		const { sql, bindings } = statement(binding.driver ?? 'sqlite');
		const started = await raceCancellationError(executions.execute(queryId, sql, 'statement', bindings ? { bindings } : undefined), request.token);
		if (!started.ok) {
			throw new Error(started.message);
		}
		const { record } = started;
		if (!isTerminalState(record.state)) {
			const done = Event.filter(executions.onDidChangeExecution, change => record === change && isTerminalState(change.state));
			await raceCancellationError(Event.toPromise(done, store), request.token);
		}
		assertBound();
		if (record.state !== 'completed' || !record.executionId || record.resultIds.length !== 1) {
			throw new Error(record.error?.data.safeDetail ?? localize('nyala.preview.failed', "The table preview could not be read."));
		}
		const resultId = record.resultIds[0];
		const lease = executions.acquireResult(record.executionId, resultId);
		if (!lease) {
			throw new Error(localize('nyala.preview.expired', "This preview expired. Reload the page."));
		}
		store.add(lease);
		return await consume({ queryId, binding, lease, elapsedMs: record.elapsedMs, token: request.token });
	} catch (error) {
		if (timedOut) {
			throw new Error(localize('nyala.preview.timeout', "The table preview timed out."));
		}
		throw error;
	} finally {
		store.dispose();
		contexts.release(queryId);
	}
}

/** Count on demand without passing a database integer through a JavaScript number or relying on row estimates. */
export async function countObjectRows(contexts: INyalaQueryContextService, executions: INyalaQueryExecutionService, table: INyalaObjectLocation, token: CancellationToken, scope?: INyalaFilterScope): Promise<bigint> {
	return withObjectResult(contexts, executions, table, token, driver => {
		return scope ? filteredStatement(table, driver, scope, 'count') : { sql: 'SELECT COUNT(*) FROM ' + previewName(table, driver) };
	}, async ({ lease, token: readToken }) => {
		const result = await raceCancellationError(executions.fetchPage(lease, null, 2), readToken);
		if (readToken.isCancellationRequested) {
			throw new CancellationError();
		}
		const cell = result.rows[0]?.[0];
		// MySQL unsigned integers above the signed 64-bit range arrive as exact decimals.
		if (result.hasMore === false && result.nextCursor === null && result.columns.length === 1 && result.rows.length === 1 && result.rows[0].length === 1
			&& (cell?.type === 'int64' || cell?.type === 'decimal') && typeof cell.text === 'string' && /^(?:0|[1-9]\d{0,19})$/.test(cell.text)) {
			const total = BigInt(cell.text);
			if (total <= (cell.type === 'int64' ? 9223372036854775807n : 18446744073709551615n)) {
				return total;
			}
		}
		throw new Error(localize('nyala.preview.invalidCount', "The database did not return a valid row count."));
	});
}

export async function loadObjectPage(contexts: INyalaQueryContextService, executions: INyalaQueryExecutionService, table: INyalaObjectLocation, keys: readonly string[], offset: number, token: CancellationToken, scope?: INyalaFilterScope, pageSize = defaultPageSize): Promise<INyalaQueryResultsState> {
	return withObjectResult<INyalaQueryResultsState>(contexts, executions, table, token, driver => {
		if (!scope) {
			return { sql: previewQuery(table, keys, driver, offset, pageSize) };
		}
		const statement = filteredStatement(table, driver, scope);
		return { ...statement, sql: statement.sql + pageClause(offset, pageSize) };
	}, async ({ queryId, binding, lease, elapsedMs, token: readToken }) => {
		const result = await raceCancellationError(executions.fetchPage(lease, null, pageSize + 1), readToken);
		if (readToken.isCancellationRequested) {
			throw new CancellationError();
		}
		if (result.hasMore && !result.rows.length) {
			throw new Error(localize('nyala.preview.empty', "The cursor did not advance."));
		}
		// A frame can be smaller than the requested page. Advance by the actual visible row count.
		return {
			queryId, resultId: lease.resultId, dialect: binding.driver, elapsedMs, connectionName: binding.profileName,
			phase: 'ready', columns: result.columns, rows: result.rows.slice(0, pageSize),
			hasMore: result.hasMore || result.rows.length > pageSize, rowOffset: offset, canCancel: false,
			rowCountEstimate: undefined, message: undefined, resultIndex: 0, resultCount: 1,
		};
	});
}
