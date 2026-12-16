/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The window-level owner of a bounded result page (N-204). It follows the most recently focused
// Nyala query, but the lease and page belong to the query, not to a view: two split views of the
// same query therefore share one acquisition and one page request.
//
// Only the execution service may touch the runtime. This model acquires a result lease, reads one
// page at a time, and disposes the lease when the query closes, the result is replaced by a rerun, the
// runtime generation changes, or the window goes away.

import { Emitter, Event } from '../../../../../base/common/event.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { INyalaConnectionService } from '../../connections/common/nyalaConnectionService.js';
import { INyalaExecutionRecord, NyalaExecutionState } from './nyalaQueryExecution.js';
import { INyalaQueryContextService } from './nyalaQueryContext.js';
import { INyalaQueryExecutionService, INyalaResultLease } from './nyalaQueryExecutionService.js';
import { NyalaQueryEditorInput } from './nyalaQueryEditorInput.js';

export type NyalaResultsPhase =
	| 'empty'
	| 'running'
	| 'cancelling'
	| 'loading'
	| 'ready'
	| 'completed'
	| 'failed'
	| 'cancelled'
	| 'unknown'
	| 'unavailable';

export interface INyalaResultColumn {
	readonly ordinal: number;
	readonly name: string;
	readonly nativeType: string;
}

export interface INyalaQueryResultsState {
	readonly queryId: string | undefined;
	readonly title: string;
	readonly connectionName: string | undefined;
	readonly phase: NyalaResultsPhase;
	readonly columns: readonly INyalaResultColumn[];
	readonly rows: readonly (readonly NyalaCell[])[];
	readonly hasMore: boolean;
	readonly rowOffset: number;
	readonly canCancel: boolean;
	readonly rowCountEstimate: number | undefined;
	readonly message: string | undefined;
	readonly resultIndex: number | undefined;
	readonly resultCount: number | undefined;
}

export const INyalaQueryResultsService = createDecorator<INyalaQueryResultsService>('nyalaQueryResultsService');

export interface INyalaQueryResultsService {
	readonly _serviceBrand: undefined;
	readonly onDidChange: Event<void>;
	readonly active: INyalaQueryResultsState;
	nextPage(): void;
	nextResult(): void;
	cancelActive(): Promise<void>;
	/** A snapshot for tests and future result navigation; the active view uses `active`. */
	get(queryId: string): INyalaQueryResultsState | undefined;
}

const PAGE_LIMIT = 100;
const MAX_QUERY_ENTRIES = 2;

interface IQueryEntry {
	readonly queryId: string;
	title: string;
	connectionName: string | undefined;
	requestId: string;
	executionId: string | undefined;
	state: NyalaExecutionState | undefined;
	resultId: string | undefined;
	resultCount: number;
	lease: INyalaResultLease | undefined;
	phase: NyalaResultsPhase;
	columns: readonly INyalaResultColumn[];
	rows: readonly (readonly NyalaCell[])[];
	nextCursor: string | null;
	rowOffset: number;
	resultIndex: number;
	rowCountEstimate: number | undefined;
	message: string | undefined;
	/** Invalidates a page read that was overtaken by a rerun, close or runtime change. */
	version: number;
}

export class NyalaQueryResultsService extends Disposable implements INyalaQueryResultsService {

	declare readonly _serviceBrand: undefined;

	private readonly _onDidChange = this._register(new Emitter<void>());
	readonly onDidChange: Event<void> = this._onDidChange.event;

	private readonly entries = new Map<string, IQueryEntry>();
	private activeQueryId: string | undefined;
	private activeTitle: string | undefined;
	private activeConnectionName: string | undefined;
	private lastRuntimeGeneration: number;
	private lastRuntimeStatus: string;

	constructor(
		@IEditorService private readonly editorService: IEditorService,
		@INyalaQueryExecutionService private readonly executionService: INyalaQueryExecutionService,
		@INyalaQueryContextService private readonly contextService: INyalaQueryContextService,
		@INyalaConnectionService private readonly connectionService: INyalaConnectionService,
	) {
		super();
		this.lastRuntimeGeneration = this.connectionService.runtimeState.generation;
		this.lastRuntimeStatus = this.connectionService.runtimeState.status;

		this._register(this.editorService.onDidActiveEditorChange(() => this.syncActiveEditor()));
		this._register(this.connectionService.onDidChangeConnections(() => this.syncActiveConnection()));
		this._register(this.connectionService.onDidChangeRuntime(state => this.onRuntimeState(state.generation, state.status)));
		this._register(this.executionService.onDidChangeExecution(record => this.onExecutionChanged(record)));
		this._register(this.contextService.onDidRelease(queryId => this.forget(queryId)));
		this.syncActiveEditor();
	}

	get active(): INyalaQueryResultsState {
		const queryId = this.activeQueryId;
		if (!queryId) {
			return emptyState(undefined, localize('nyala.results.title.empty', 'Results'), undefined);
		}
		const entry = this.entries.get(queryId);
		if (!entry) {
			return emptyState(queryId, this.activeTitle ?? queryTitle(queryId), this.activeConnectionName);
		}
		return stateOf(entry);
	}

	get(queryId: string): INyalaQueryResultsState | undefined {
		const entry = this.entries.get(queryId);
		return entry ? stateOf(entry) : undefined;
	}

	private syncActiveEditor(): void {
		const input = this.editorService.activeEditor;
		if (!(input instanceof NyalaQueryEditorInput)) {
			// The user is in the Panel, a terminal or another editor. Keep the query source that
			// produced the visible result instead of blanking the Panel.
			return;
		}
		this.activeQueryId = input.queryId;
		this.activeTitle = input.getName();
		this.syncActiveConnection();
		// The view may have been created after the query finished.
		const current = this.executionService.getExecution(input.queryId);
		if (current && !this.entries.has(input.queryId)) {
			this.onExecutionChanged(current);
		}
	}

	private syncActiveConnection(): void {
		const input = this.editorService.activeEditor;
		if (!(input instanceof NyalaQueryEditorInput) || input.queryId !== this.activeQueryId) {
			return;
		}
		this.activeConnectionName = input.getContext().binding?.profileName;
		this._onDidChange.fire();
	}

	private onExecutionChanged(record: INyalaExecutionRecord): void {
		const queryId = record.snapshot.queryId;
		if (record.abandoned || this.executionService.getExecution(queryId)?.requestId !== record.requestId) {
			return;
		}
		let entry = this.entries.get(queryId);
		if (!entry) {
			this.makeRoom();
			entry = {
				queryId,
				title: queryTitle(queryId),
				connectionName: record.snapshot.profileName,
				requestId: record.requestId,
				executionId: record.executionId,
				state: record.state,
				resultId: undefined,
				resultCount: record.resultIds.length,
				lease: undefined,
				phase: phaseForState(record.state),
				columns: [],
				rows: [],
				nextCursor: null,
				rowOffset: 0,
				resultIndex: 0,
				rowCountEstimate: undefined,
				message: errorOf(record),
				version: 0,
			};
			this.entries.set(queryId, entry);
		} else if (entry.requestId !== record.requestId) {
			this.resetEntry(entry, record);
		}

		entry.executionId = record.executionId;
		entry.state = record.state;
		entry.resultCount = record.resultIds.length;
		entry.connectionName = record.snapshot.profileName;
		if (!entry.resultId) {
			entry.message = errorOf(record);
			entry.phase = phaseForState(record.state);
			const firstResult = record.resultIds[0];
			if (firstResult && record.executionId) {
				this.acquire(entry, record.executionId, firstResult);
			}
		}
		this._onDidChange.fire();
	}

	private resetEntry(entry: IQueryEntry, record: INyalaExecutionRecord): void {
		this.disposeLease(entry);
		entry.requestId = record.requestId;
		entry.executionId = record.executionId;
		entry.state = record.state;
		entry.resultId = undefined;
		entry.resultCount = record.resultIds.length;
		entry.phase = phaseForState(record.state);
		entry.columns = [];
		entry.rows = [];
		entry.nextCursor = null;
		entry.rowOffset = 0;
		entry.resultIndex = 0;
		entry.rowCountEstimate = undefined;
		entry.message = errorOf(record);
		entry.version++;
	}

	private get activeEntry(): IQueryEntry | undefined {
		const entry = this.activeQueryId ? this.entries.get(this.activeQueryId) : undefined;
		const record = entry && this.executionService.getExecution(entry.queryId);
		return record && !record.abandoned && record.requestId === entry?.requestId ? entry : undefined;
	}

	async cancelActive(): Promise<void> {
		const entry = this.activeEntry;
		if (entry?.phase !== 'running' || !entry.executionId) {
			return;
		}
		entry.phase = 'cancelling';
		this._onDidChange.fire();
		await this.executionService.cancel(entry.executionId);
	}

	nextPage(): void {
		const entry = this.activeEntry;
		if (entry?.phase !== 'ready' || !entry.lease || entry.nextCursor === null) {
			return;
		}
		entry.phase = 'loading';
		void this.loadPage(entry, entry.lease, ++entry.version, entry.nextCursor);
		this._onDidChange.fire();
	}

	nextResult(): void {
		const entry = this.activeEntry;
		if (entry?.phase !== 'ready' || !entry.executionId) {
			return;
		}
		const resultId = this.executionService.getExecution(entry.queryId)?.resultIds[entry.resultIndex + 1];
		if (resultId) {
			entry.resultIndex++;
			this.acquire(entry, entry.executionId, resultId);
			this._onDidChange.fire();
		}
	}

	private acquire(entry: IQueryEntry, executionId: string, resultId: string): void {
		this.disposeLease(entry);
		entry.resultId = resultId;
		entry.rows = [];
		entry.columns = [];
		entry.nextCursor = null;
		entry.rowOffset = 0;
		entry.rowCountEstimate = undefined;
		entry.version++;
		const version = entry.version;
		const lease = this.executionService.acquireResult(executionId, resultId);
		if (!lease) {
			entry.phase = 'unavailable';
			entry.message = localize('nyala.results.unavailable', 'This result is no longer available.');
			return;
		}
		entry.lease = lease;
		entry.phase = 'loading';
		entry.message = undefined;
		void this.loadPage(entry, lease, version, null);
	}

	private async loadPage(entry: IQueryEntry, lease: INyalaResultLease, version: number, cursor: string | null): Promise<void> {
		try {
			const page = await this.executionService.fetchPage(lease, cursor, PAGE_LIMIT);
			if (!this.isCurrent(entry, lease, version)) {
				return;
			}
			entry.rowOffset += entry.rows.length;
			entry.columns = page.columns;
			entry.rows = page.rows;
			entry.nextCursor = page.hasMore ? page.nextCursor : null;
			entry.rowCountEstimate = page.rowCountEstimate;
			entry.phase = 'ready';
			entry.message = undefined;
		} catch (error) {
			if (!this.isCurrent(entry, lease, version)) {
				return;
			}
			this.disposeLease(entry);
			entry.phase = 'unavailable';
			entry.message = error instanceof Error ? error.message : String(error);
		}
		this._onDidChange.fire();
	}

	private isCurrent(entry: IQueryEntry, lease: INyalaResultLease, version: number): boolean {
		return this.entries.get(entry.queryId) === entry
			&& entry.lease === lease
			&& entry.version === version
			&& !lease.isDisposed;
	}

	private forget(queryId: string): void {
		const entry = this.entries.get(queryId);
		if (!entry) {
			return;
		}
		this.disposeLease(entry);
		this.entries.delete(queryId);
		if (this.activeQueryId === queryId) {
			this.activeQueryId = undefined;
			this.activeTitle = undefined;
			this.activeConnectionName = undefined;
		}
		this._onDidChange.fire();
	}

	private onRuntimeState(generation: number, status: string): void {
		const changed = generation !== this.lastRuntimeGeneration || status !== this.lastRuntimeStatus;
		this.lastRuntimeGeneration = generation;
		this.lastRuntimeStatus = status;
		if (!changed || (status === 'ready' && this.entries.size === 0)) {
			return;
		}
		let affected = false;
		for (const entry of this.entries.values()) {
			if (!entry.lease && !entry.executionId) {
				continue;
			}
			this.disposeLease(entry);
			entry.version++;
			entry.executionId = undefined;
			entry.resultId = undefined;
			entry.phase = 'unavailable';
			entry.message = localize('nyala.results.runtimeChanged', 'The runtime restarted. Run the query again to see a result.');
			affected = true;
		}
		if (affected) {
			this._onDidChange.fire();
		}
	}

	private makeRoom(): void {
		if (this.entries.size < MAX_QUERY_ENTRIES) {
			return;
		}
		const candidate = [...this.entries.keys()].find(queryId => queryId !== this.activeQueryId) ?? [...this.entries.keys()][0];
		if (!candidate) {
			return;
		}
		const entry = this.entries.get(candidate);
		if (entry) {
			this.disposeLease(entry);
		}
		this.entries.delete(candidate);
	}

	private disposeLease(entry: IQueryEntry): void {
		const lease = entry.lease;
		entry.lease = undefined;
		entry.columns = [];
		entry.rows = [];
		entry.nextCursor = null;
		lease?.dispose();
	}

	override dispose(): void {
		for (const entry of this.entries.values()) {
			this.disposeLease(entry);
		}
		this.entries.clear();
		super.dispose();
	}
}

function stateOf(entry: IQueryEntry): INyalaQueryResultsState {
	return {
		queryId: entry.queryId,
		title: entry.title,
		connectionName: entry.connectionName,
		phase: entry.phase,
		columns: entry.columns,
		rows: entry.rows,
		hasMore: entry.nextCursor !== null,
		rowOffset: entry.rowOffset,
		canCancel: entry.phase === 'running' && !!entry.executionId,
		rowCountEstimate: entry.rowCountEstimate,
		message: entry.message,
		resultIndex: entry.resultCount > 0 ? entry.resultIndex + 1 : undefined,
		resultCount: entry.resultCount || undefined,
	};
}

function emptyState(queryId: string | undefined, title: string, connectionName: string | undefined): INyalaQueryResultsState {
	return {
		queryId,
		title,
		connectionName,
		phase: 'empty',
		columns: [],
		rows: [],
		hasMore: false,
		rowOffset: 0,
		canCancel: false,
		rowCountEstimate: undefined,
		message: undefined,
		resultIndex: undefined,
		resultCount: undefined,
	};
}

function queryTitle(queryId: string): string {
	return localize('nyala.results.queryName', 'Query {0}', queryId.slice(0, 8));
}

function phaseForState(state: NyalaExecutionState): NyalaResultsPhase {
	switch (state) {
		case 'queued':
		case 'running':
		case 'streaming':
			return 'running';
		case 'cancel_requested':
			return 'cancelling';
		case 'completed':
			return 'completed';
		case 'failed':
			return 'failed';
		case 'cancelled':
			return 'cancelled';
		case 'unknown':
			return 'unknown';
	}
}

function errorOf(record: INyalaExecutionRecord): string | undefined {
	if (record.error) {
		return record.error.data.safeDetail ?? record.error.message;
	}
	if (record.metadataUnavailable) {
		return record.metadataUnavailable;
	}
	if (record.resultLimitReached) {
		return localize('nyala.results.limitReached', 'The query produced more results than this window can keep open.');
	}
	if (record.state === 'unknown') {
		return localize('nyala.results.unknown', 'The query outcome is unknown.');
	}
	return undefined;
}
