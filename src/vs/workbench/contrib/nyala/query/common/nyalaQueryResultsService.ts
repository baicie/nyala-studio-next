/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// One forward-only read and a bounded display window per query. Split editors share both.
//
// Only the execution service may touch the runtime. This model acquires a result lease, reads one
// page at a time, and disposes the lease when the query closes, the result is replaced by a rerun, the
// runtime generation changes, or the window goes away.

import { Emitter, Event } from '../../../../../base/common/event.js';
import { Disposable, IDisposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { isNyalaPreviewQuery } from '../../connections/common/nyalaCatalog.js';
import { INyalaConnectionService } from '../../connections/common/nyalaConnectionService.js';
import { INyalaExecutionRecord, isTerminalState, NyalaExecutionState } from './nyalaQueryExecution.js';
import { INyalaQueryContextService } from './nyalaQueryContext.js';
import { INyalaQueryExecutionService, INyalaResultLease } from './nyalaQueryExecutionService.js';
import { NyalaQueryEditorInput } from './nyalaQueryEditorInput.js';
import { INyalaScriptProgress, NyalaScriptRun } from './nyalaScriptRun.js';
import { countParameters, NyalaSqlDialect, splitSqlStatements } from './nyalaSqlStatements.js';

export type NyalaResultsPhase =
	| 'empty'
	| 'running'
	| 'cancelling'
	| 'loading'
	| 'ready'
	| 'stopped'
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
	readonly dialect?: NyalaSqlDialect;
	readonly script?: INyalaScriptProgress;
	readonly isExplain?: boolean;
	readonly exportExecutionId?: string;
	readonly queryId: string | undefined;
	readonly resultId: string | undefined;
	readonly elapsedMs: number | undefined;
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
	runScript(queryId: string, sql: string, continueOnError: boolean): Promise<string | undefined>;
	selectStatement(index: number): void;
	cancelActive(): Promise<void>;
	/** A snapshot for tests and future result navigation; the active view uses `active`. */
	get(queryId: string): INyalaQueryResultsState | undefined;
}

const FIRST_PAGE_ROWS = 100;
const NEXT_PAGE_ROWS = 500;
export const NYALA_MAX_CACHED_ROWS = 4000;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_QUERY_ENTRIES = 2;

// Charge both fixed cell overhead and UTF-16 payload, without serializing or copying values.
function rowBytes(row: readonly NyalaCell[]): number {
	let bytes = 32 + row.length * 64;
	for (const cell of row) {
		switch (cell.type) {
			case 'string': bytes += cell.value.length * 2; break;
			case 'int64':
			case 'decimal': bytes += cell.text.length * 2; break;
			case 'timestampTz':
			case 'date': bytes += cell.iso.length * 2; break;
			case 'bytes': bytes += cell.data.length * 2; break;
		}
	}
	return bytes;
}

/**
 * Share immutable, repeated scalar cells within one page. No cross-query dictionary or
 * retained database values. Keep charging each logical cell against the full cache budget.
 */
function compactPage(rows: readonly (readonly NyalaCell[])[]): readonly (readonly NyalaCell[])[] {
	if (rows.length * (rows[0]?.length ?? 0) < 1024) {
		return rows;
	}
	const values = new Map<string, NyalaCell>();
	const missing: NyalaCell = { type: 'null' };
	function intern(cell: NyalaCell): NyalaCell {
		if (cell.type === 'null') {
			return missing;
		}
		const key = cell.type === 'string' ? cell.value : cell.type === 'int64' || cell.type === 'decimal' ? cell.text : undefined;
		if (key === undefined || key.length > 64) {
			return cell;
		}
		const existing = values.get(key);
		if (existing?.type === cell.type) {
			return existing;
		}
		if (!existing && values.size < 2048) {
			values.set(key, cell);
		}
		return cell;
	}
	return rows.map(row => row.map(intern));
}

interface IQueryEntry {
	dialect?: NyalaSqlDialect;
	isExplain: boolean;
	exportable: boolean;
	bindingListener?: IDisposable;
	readonly queryId: string;
	elapsedMs: number | undefined;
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
	bytes: number;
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
	private readonly scripts = new Map<string, NyalaScriptRun>();
	private activeQueryId: string | undefined;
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
			return emptyState(undefined, undefined);
		}
		const script = this.scripts.get(queryId);
		if (script) {
			return script.state();
		}
		const entry = this.entries.get(queryId);
		if (!entry) {
			return emptyState(queryId, this.activeConnectionName);
		}
		return stateOf(entry, this.executionService);
	}

	get(queryId: string): INyalaQueryResultsState | undefined {
		const entry = this.entries.get(queryId);
		return this.scripts.get(queryId)?.state() ?? (entry ? stateOf(entry, this.executionService) : undefined);
	}

	async runScript(queryId: string, sql: string, continueOnError: boolean): Promise<string | undefined> {
		const context = this.contextService.get(queryId);
		const binding = context?.binding;
		if (!context || !binding || !context.readOnly || context.transaction || context.transactionIssue || !context.canExecute(this.contextService.runtimeState)) {
			return localize('nyala.script.target', "Use a connected read-only tab outside a transaction.");
		}
		const current = this.executionService.getExecution(queryId);
		if (this.scripts.get(queryId)?.running || (current && !isTerminalState(current.state))) {
			return localize('nyala.script.busy', "This tab is busy. Wait for it to finish or cancel the active query.");
		}
		const dialect = binding.driver ?? 'sqlite';
		if (sql.length > 1024 * 1024) {
			return localize('nyala.script.large', "Select a smaller script of at most 1,048,576 characters.");
		}
		const parsed = splitSqlStatements(sql, dialect);
		if (!parsed.ok || parsed.statements.length < 1 || parsed.statements.length > 64) {
			return localize('nyala.script.invalid', "Select 1 to 64 complete statements. Check the quotes, comments and statement boundaries.");
		}
		if (parsed.statements.some(statement => countParameters(statement.text, dialect) !== 0)) {
			return localize('nyala.script.parameters', "Run parameterized statements individually to bind their values.");
		}
		if (this.scripts.size >= MAX_QUERY_ENTRIES && !this.scripts.has(queryId)) {
			const idle = [...this.scripts.values()].find(run => !run.running);
			if (!idle) {
				return localize('nyala.script.limit', "Two scripts are already running. Wait for one of them to finish.");
			}
			this.clearScript(idle.queryId);
		}
		this.clearScript(queryId);
		const entry = this.entries.get(queryId);
		if (entry) {
			this.disposeLease(entry);
			this.entries.delete(queryId);
		}
		const run = new NyalaScriptRun(queryId, binding, parsed.statements.length, this.contextService, this.executionService, () => this._onDidChange.fire(), rowBytes);
		this.scripts.set(queryId, run);
		run.watch(context.onDidChangeBinding, () => this.clearScript(queryId));
		await run.run(parsed.statements, continueOnError);
		return undefined;
	}

	selectStatement(index: number): void {
		if (this.activeQueryId) {
			this.scripts.get(this.activeQueryId)?.select(index);
		}
	}

	private clearScript(queryId: string): void {
		const script = this.scripts.get(queryId);
		if (script) {
			this.scripts.delete(queryId);
			script.dispose();
			this._onDidChange.fire();
		}
	}

	private syncActiveEditor(): void {
		const input = this.editorService.activeEditor;
		if (!(input instanceof NyalaQueryEditorInput)) {
			// The user is in the Panel, a terminal or another editor. Keep the query source that
			// produced the visible result instead of blanking the Panel.
			return;
		}
		this.activeQueryId = input.queryId;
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
		if (record.snapshot.scriptId) {
			// A cancel reply may settle the script before query.getState returns its result IDs.
			const script = this.scripts.get(queryId);
			if (!script?.running || script.id !== record.snapshot.scriptId) {
				NyalaScriptRun.release(this.executionService, record);
			}
			return;
		}
		if (isNyalaPreviewQuery(queryId) || record.abandoned || this.executionService.getExecution(queryId)?.requestId !== record.requestId) {
			return;
		}
		this.clearScript(queryId);
		let entry = this.entries.get(queryId);
		if (!entry) {
			this.makeRoom();
			entry = {
				isExplain: record.snapshot.mode === 'explain',
				exportable: !!record.snapshot.exportable,
				queryId,
				elapsedMs: record.elapsedMs,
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
				bytes: 0,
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

		entry.dialect = record.snapshot.driver ?? 'sqlite';
		entry.executionId = record.executionId;
		entry.state = record.state;
		entry.resultCount = record.resultIds.length;
		entry.connectionName = record.snapshot.profileName;
		entry.elapsedMs = record.elapsedMs;
		if (!entry.resultId) {
			entry.message = errorOf(record);
			entry.phase = phaseForState(record.state);
			const firstResult = record.resultIds[0];
			if (firstResult && record.executionId) {
				this.acquire(entry, record.executionId, firstResult);
			}
		}
		this.checkExportBinding(entry);
		this._onDidChange.fire();
	}

	private resetEntry(entry: IQueryEntry, record: INyalaExecutionRecord): void {
		this.disposeLease(entry);
		entry.requestId = record.requestId;
		entry.isExplain = record.snapshot.mode === 'explain';
		entry.exportable = !!record.snapshot.exportable;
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
		const script = this.activeQueryId ? this.scripts.get(this.activeQueryId) : undefined;
		if (script) {
			await script.cancel();
			return;
		}
		const entry = this.activeEntry;
		if (entry?.lease && (entry.phase === 'loading' || entry.nextCursor !== null)) {
			// Execution already handed off a cursor. Release that iterator, never cancel a
			// different statement that may now be running on the same session.
			this.endRead(entry);
			entry.phase = 'stopped';
			entry.rowCountEstimate = undefined;
			this._onDidChange.fire();
			return;
		}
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
		if (!entry?.executionId || (entry.phase !== 'ready' && entry.phase !== 'stopped')) {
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
		if (entry.exportable) {
			entry.bindingListener = this.contextService.get(entry.queryId)?.onDidChangeBinding(() => {
				this.checkExportBinding(entry);
				this._onDidChange.fire();
			});
		}
		entry.phase = 'loading';
		entry.message = undefined;
		void this.loadPage(entry, lease, version, null);
	}

	private async loadPage(entry: IQueryEntry, lease: INyalaResultLease, version: number, cursor: string | null): Promise<void> {
		try {
			const page = await this.executionService.fetchPage(lease, cursor, cursor === null ? FIRST_PAGE_ROWS : NEXT_PAGE_ROWS);
			if (!this.isCurrent(entry, lease, version)) {
				return;
			}
			if (page.hasMore && (!page.nextCursor || page.nextCursor === cursor || !page.rows.length)) {
				throw new Error(localize('nyala.results.cursor', 'The result cursor did not advance.'));
			}
			if (cursor === null) {
				entry.columns = page.columns;
			} else if (page.columns.length !== entry.columns.length || page.columns.some((column, index) =>
				column.ordinal !== entry.columns[index].ordinal || column.name !== entry.columns[index].name)) {
				throw new Error(localize('nyala.results.changed', 'The result columns changed during reading.'));
			}
			const incoming = compactPage(page.rows);
			let bytes = entry.bytes;
			for (const row of page.rows) {
				const size = rowBytes(row);
				if (size > MAX_BYTES) {
					throw new Error(localize('nyala.results.rowTooLarge', 'A row exceeds the result display budget.'));
				}
				bytes += size;
			}
			let evicted = 0;
			while (entry.rows.length + incoming.length - evicted > NYALA_MAX_CACHED_ROWS || bytes > MAX_BYTES) {
				bytes -= rowBytes(evicted < entry.rows.length ? entry.rows[evicted] : incoming[evicted - entry.rows.length]);
				evicted++;
			}
			const rows = entry.rows.slice(evicted);
			for (let index = Math.max(0, evicted - entry.rows.length); index < incoming.length; index++) {
				rows.push(incoming[index]);
			}
			entry.rows = rows;
			entry.rowOffset += evicted;
			entry.bytes = bytes;
			entry.nextCursor = page.hasMore ? page.nextCursor : null;
			entry.rowCountEstimate = page.hasMore ? page.rowCountEstimate : entry.rowOffset + entry.rows.length;
			entry.phase = 'ready';
			entry.message = undefined;
			// An export reuses the complete retained result even after the last grid page.
			if (!page.hasMore && !entry.exportable) {
				this.endRead(entry);
			}
		} catch (error) {
			if (!this.isCurrent(entry, lease, version)) {
				return;
			}
			this.endRead(entry);
			entry.phase = entry.rows.length ? 'ready' : 'unavailable';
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
		if (entry) {
			this.disposeLease(entry);
			this.entries.delete(queryId);
		}
		const active = this.activeQueryId === queryId;
		if (active) {
			this.activeQueryId = undefined;
			this.activeConnectionName = undefined;
		}
		if (this.scripts.has(queryId)) {
			this.clearScript(queryId);
		} else if (entry || active) {
			this._onDidChange.fire();
		}
	}

	private onRuntimeState(generation: number, status: string): void {
		const changed = generation !== this.lastRuntimeGeneration || status !== this.lastRuntimeStatus;
		this.lastRuntimeGeneration = generation;
		this.lastRuntimeStatus = status;
		if (changed) {
			for (const queryId of this.scripts.keys()) {
				this.clearScript(queryId);
			}
		}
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

	private checkExportBinding(entry: IQueryEntry): void {
		if (entry.exportable && entry.lease && !this.executionService.hasExportBinding(entry.lease)) {
			this.endRead(entry);
			entry.phase = entry.columns.length ? 'ready' : 'unavailable';
			entry.message = localize('nyala.results.noExport', 'The original connection or result is no longer available. Run the query again to export.');
		}
	}

	private endRead(entry: IQueryEntry): void {
		entry.bindingListener?.dispose();
		entry.bindingListener = undefined;
		entry.version++;
		const lease = entry.lease;
		entry.lease = undefined;
		entry.nextCursor = null;
		lease?.dispose();
	}

	private disposeLease(entry: IQueryEntry): void {
		this.endRead(entry);
		entry.columns = [];
		entry.rows = [];
		entry.bytes = 0;
		entry.rowOffset = 0;
	}

	override dispose(): void {
		for (const queryId of this.scripts.keys()) {
			this.clearScript(queryId);
		}
		for (const entry of this.entries.values()) {
			this.disposeLease(entry);
		}
		this.entries.clear();
		super.dispose();
	}
}

function stateOf(entry: IQueryEntry, execution: INyalaQueryExecutionService): INyalaQueryResultsState {
	return {
		dialect: entry.dialect,
		queryId: entry.queryId,
		resultId: entry.resultId,
		elapsedMs: entry.elapsedMs,
		connectionName: entry.connectionName,
		phase: entry.phase,
		columns: entry.columns,
		rows: entry.rows,
		hasMore: entry.nextCursor !== null,
		rowOffset: entry.rowOffset,
		isExplain: entry.isExplain,
		exportExecutionId: entry.exportable && entry.lease && execution.canExport(entry.lease)
			&& (entry.phase === 'ready' || (entry.phase === 'loading' && entry.rows.length > 0)) ? entry.executionId : undefined,
		canCancel: (entry.phase === 'running' && !!entry.executionId) || (!!entry.lease && (entry.phase === 'loading' || entry.nextCursor !== null)),
		rowCountEstimate: entry.rowCountEstimate,
		message: entry.message,
		resultIndex: entry.resultCount > 0 ? entry.resultIndex + 1 : undefined,
		resultCount: entry.resultCount || undefined,
	};
}

function emptyState(queryId: string | undefined, connectionName: string | undefined): INyalaQueryResultsState {
	return {
		queryId,
		resultId: undefined,
		elapsedMs: undefined,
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
