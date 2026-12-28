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
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { isTerminalState } from '../../query/common/nyalaQueryExecution.js';
import { INyalaQueryExecutionService } from '../../query/common/nyalaQueryExecutionService.js';
import type { INyalaQueryResultsState } from '../../query/common/nyalaQueryResultsService.js';
import { INyalaObjectLocation, NYALA_PREVIEW_PREFIX, qualifiedName, quoteIdentifier, sameSession } from './nyalaCatalog.js';

const pageSize = 100;

/** OFFSET is an internal bounded integer. All identifiers come from the original catalog, quoted separately. */
export function previewQuery(table: Pick<INyalaObjectLocation, 'name' | 'schema'>, keys: readonly string[], driver: INyalaConnectionTarget['driver'], offset: number): string {
	if (!Number.isSafeInteger(offset) || offset < 0 || (driver !== 'sqlite' && !table.schema)) {
		throw new Error(localize('nyala.preview.invalid', "The requested page or schema is invalid."));
	}
	const order = keys.length ? ' ORDER BY ' + keys.map(key => quoteIdentifier(key, driver)).join(', ') : '';
	return `SELECT * FROM ${qualifiedName(table.name, table.schema, driver)}${order} LIMIT ${pageSize + 1} OFFSET ${offset}`;
}

/**
 * Own one short-lived query context per page. The normal query service enforces read-only,
 * transaction ownership and generation checks. Releasing the context also cancels an
 * outstanding execution, including a late acknowledgement with a previously unknown ID.
 */
export async function loadObjectPage(contexts: INyalaQueryContextService, executions: INyalaQueryExecutionService, table: INyalaObjectLocation, keys: readonly string[], offset: number, token: CancellationToken): Promise<INyalaQueryResultsState> {
	if (token.isCancellationRequested) {
		throw new CancellationError();
	}
	const queryId = NYALA_PREVIEW_PREFIX + generateUuid();
	const context = contexts.create(queryId);
	const store = new DisposableStore();
	const request = store.add(new CancellationTokenSource(token));
	const deadline = 40_000;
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
		if (!context.readOnly) {
			throw new Error(localize('nyala.preview.readOnly', "Use a read-only connection to preview data."));
		}
		const binding = bound.binding;
		const assertBound = () => {
			if (request.token.isCancellationRequested || context.binding !== binding) {
				throw new CancellationError();
			}
		};
		assertBound();
		const sql = previewQuery(table, keys, binding.driver ?? 'sqlite', offset);
		const started = await raceCancellationError(executions.execute(queryId, sql, 'statement'), request.token);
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
		const result = await raceCancellationError(executions.fetchPage(lease, null, pageSize + 1), request.token);
		assertBound();
		if (result.hasMore && !result.rows.length) {
			throw new Error(localize('nyala.preview.empty', "The cursor did not advance."));
		}
		// A frame can be smaller than the requested page. Advance by the actual visible row count.
		return {
			queryId, resultId, dialect: binding.driver, elapsedMs: record.elapsedMs, connectionName: binding.profileName,
			phase: 'ready', columns: result.columns, rows: result.rows.slice(0, pageSize),
			hasMore: result.hasMore || result.rows.length > pageSize, rowOffset: offset, canCancel: false,
			rowCountEstimate: undefined, message: undefined, resultIndex: 0, resultCount: 1,
		};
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
