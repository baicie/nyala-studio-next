/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Event } from '../../../../../base/common/event.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { localize } from '../../../../../nls.js';
import type { NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import type { INyalaQueryBinding, INyalaQueryContextService } from './nyalaQueryContext.js';
import { INyalaExecutionRecord, isTerminalState } from './nyalaQueryExecution.js';
import type { INyalaQueryExecutionService, INyalaResultLease } from './nyalaQueryExecutionService.js';
import type { INyalaQueryResultsState, INyalaResultColumn, NyalaResultsPhase } from './nyalaQueryResultsService.js';
import type { INyalaSqlStatement } from './nyalaSqlStatements.js';

export type NyalaScriptStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown' | 'skipped';

export interface INyalaScriptStep {
	readonly status: NyalaScriptStatus;
	readonly elapsedMs?: number;
	readonly message?: string;
}

export interface INyalaScriptProgress {
	readonly id: string;
	readonly steps: readonly INyalaScriptStep[];
	readonly selected: number;
	readonly running: boolean;
}

interface IStep extends INyalaScriptStep {
	status: NyalaScriptStatus;
	elapsedMs?: number;
	message?: string;
	columns: readonly INyalaResultColumn[];
	rows: (readonly NyalaCell[])[];
}

/**
 * A script owns one in-flight request at a time. Each result gets a bounded
 * preview, so even a long script does not accumulate handles or block new work.
 * The log deliberately contains neither statement text nor input values.
 */
export class NyalaScriptRun extends Disposable {
	readonly id = generateUuid();
	private readonly source = this._register(new CancellationTokenSource());
	private readonly steps: IStep[];
	private selected = 0;
	private follow = true;
	private current = 0;
	private cancelling = false;
	private reading: INyalaResultLease | undefined;
	private cancelSent = false;
	private finished = false;

	constructor(
		readonly queryId: string,
		private readonly binding: INyalaQueryBinding,
		count: number,
		private readonly contexts: INyalaQueryContextService,
		private readonly execution: INyalaQueryExecutionService,
		private readonly changed: () => void,
		private readonly measure: (row: readonly NyalaCell[]) => number,
	) {
		super();
		this.steps = Array.from({ length: count }, () => ({ status: 'pending', columns: [], rows: [] }));
	}

	get running(): boolean {
		return !this.finished;
	}

	watch(event: Event<void>, invalidate: () => void): void {
		this._register(event(invalidate));
	}

	select(index: number): void {
		if (Number.isInteger(index) && index >= 0 && index < this.steps.length) {
			this.follow = false;
			this.selected = index;
			this.changed();
		}
	}

	state(): INyalaQueryResultsState {
		const step = this.steps[this.selected];
		const steps = this.steps.map(({ status, elapsedMs, message }) => ({ status, elapsedMs, message }));
		const phase: NyalaResultsPhase = step.status === 'completed' ? 'ready'
			: step.status === 'pending' || step.status === 'skipped' ? 'completed'
				: this.cancelling && step.status === 'running' ? 'cancelling' : step.status;
		return {
			queryId: this.queryId, connectionName: this.binding.profileName, dialect: this.binding.driver ?? 'sqlite', phase,
			script: { id: this.id, steps, selected: this.selected, running: this.running },
			resultId: this.id + '-' + this.selected, resultCount: this.steps.length, resultIndex: this.selected + 1,
			hasMore: false, columns: step.columns, rows: step.rows, rowOffset: 0, rowCountEstimate: undefined,
			elapsedMs: step.elapsedMs, message: step.message, canCancel: this.running && !this.cancelling,
		};
	}

	async cancel(): Promise<void> {
		if (this.running) {
			this.cancelling = true;
			this.source.cancel();
			this.reading?.dispose();
			this.changed();
			await this.cancelCurrent();
		}
	}

	private async cancelCurrent(): Promise<void> {
		const record = this.execution.getExecution(this.queryId);
		if (!this.cancelSent && record?.snapshot.scriptId === this.id && record.executionId && !record.abandoned && !isTerminalState(record.state)) {
			this.cancelSent = true;
			await this.execution.cancel(record.executionId);
		}
	}

	private canContinue(): boolean {
		const context = this.contexts.get(this.queryId);
		return !this.cancelling && !this._store.isDisposed && !!context && context.binding === this.binding
			&& !context.isDisposed && !context.transaction && !context.transactionIssue && context.readOnly && context.canExecute(this.contexts.runtimeState);
	}

	async run(statements: readonly INyalaSqlStatement[], continueOnError: boolean): Promise<void> {
		const unknown = localize('nyala.script.unknown', "The result could not be confirmed. The remaining statements were skipped.");
		try {
			for (const [index, statement] of statements.entries()) {
				if (!this.canContinue()) {
					break;
				}
				this.current = index;
				if (this.follow) {
					this.selected = index;
				}
				const step = this.steps[index];
				step.status = 'running';
				const before = Date.now();
				this.changed();
				if (!this.canContinue()) {
					break;
				}
				const previous = this.execution.getExecution(this.queryId);
				const answer = await this.execution.execute(this.queryId, statement.text, 'statement', { script: { id: this.id, token: this.source.token } });
				const record = answer.ok ? answer.record : this.execution.getExecution(this.queryId);
				if (!record || record === previous || record.snapshot.scriptId !== this.id || this.execution.getExecution(this.queryId) !== record) {
					step.status = this.cancelling ? 'cancelled' : 'failed';
					step.message = localize('nyala.script.refused', "The original connection or query is unavailable.");
					break;
				}
				if (!isTerminalState(record.state) && !record.abandoned) {
					const done = Event.toPromise(Event.filter(this.execution.onDidChangeExecution, event => event === record && (isTerminalState(event.state) || event.abandoned)));
					if (this.cancelling) {
						await this.cancelCurrent();
					}
					await done;
				}
				step.elapsedMs = record.elapsedMs ?? Math.max(0, Date.now() - before);
				// Cancelling the queue does not prove that the in-flight statement was cancelled.
				if (record.state === 'cancelled' || (record.notSent && this.cancelling)) {
					step.status = 'cancelled';
					NyalaScriptRun.release(this.execution, record);
					break;
				}
				if (record.state !== 'completed') {
					step.status = record.state === 'failed' ? 'failed' : 'unknown';
					const kind = record.error?.data.kind;
					step.message = step.status === 'unknown' ? unknown : kind ?? localize('nyala.script.failed', "The statement failed.");
					NyalaScriptRun.release(this.execution, record);
					// Only unambiguous, statement-local failures may advance the queue.
					if (!this.cancelling && continueOnError && step.status === 'failed' && (kind === 'SQL_SYNTAX' || kind === 'READ_ONLY_DENIED' || kind === 'PERMISSION_DENIED')) {
						continue;
					}
					break;
				}
				if (!this.canContinue()) {
					NyalaScriptRun.release(this.execution, record);
				} else if (record.resultIds.length > 0) {
					try {
						await this.readPreview(record, step);
					} catch {
						if (!this.cancelling) {
							step.status = 'completed';
							step.message = localize('nyala.script.previewUnavailable', "The statement completed. Its result is unavailable. The remaining statements were skipped.");
							break;
						}
					}
				}
				step.status = 'completed';
				if (!this.canContinue()) {
					step.message = localize('nyala.script.previewCancelled', "The statement completed. Result preview was cancelled.");
					break;
				}
			}
		} catch {
			const step = this.steps[this.current];
			step.status = 'unknown';
			step.message = unknown;
		} finally {
			this.finished = true;
			for (const step of this.steps) {
				if (step.status === 'pending' || step.status === 'running') {
					step.status = step.status === 'pending' ? 'skipped' : 'cancelled';
				}
			}
			this.changed();
		}
	}

	static release(execution: INyalaQueryExecutionService, record: INyalaExecutionRecord): void {
		if (record.resultIds.length && record.executionId && execution.getExecutionById(record.executionId) === record) {
			for (const resultId of record.resultIds) {
				execution.acquireResult(record.executionId, resultId)?.dispose();
			}
		}
	}

	private async readPreview(record: INyalaExecutionRecord, step: IStep): Promise<void> {
		const lease = record.executionId && this.execution.acquireResult(record.executionId, record.resultIds[0]);
		if (!lease) {
			throw new Error('Result unavailable');
		}
		this.reading = lease;
		let bytes = Math.floor(16 * 1024 * 1024 / this.steps.length);
		const maxRows = Math.floor(4000 / this.steps.length);
		let cursor: string | null = null;
		try {
			do {
				const page = await this.execution.fetchPage(lease, cursor, Math.min(maxRows - step.rows.length, 250));
				if (!this.canContinue()) {
					return;
				}
				if (cursor === null) {
					bytes -= page.columns.reduce((sum, c) => sum + 80 + (c.name.length + c.nativeType.length) * 2, 0);
					if (bytes < 0) {
						break;
					}
					step.columns = page.columns;
				}
				for (const row of page.rows) {
					bytes -= this.measure(row);
					if (bytes < 0 || step.rows.length === maxRows) {
						break;
					}
					step.rows.push(row);
				}
				if (bytes < 0) {
					break;
				}
				if (!page.hasMore) {
					return;
				}
				if (!page.nextCursor || page.nextCursor === cursor || !page.rows.length) {
					throw new Error('Cursor did not advance');
				}
				cursor = page.nextCursor;
			} while (step.rows.length < maxRows);
			step.message = localize('nyala.script.preview', "Preview limited to {0} rows. Execute this statement separately to browse the full result.", step.rows.length);
		} finally {
			lease.dispose();
			this.reading = undefined;
		}
	}

	override dispose(): void {
		void this.cancel().catch(() => undefined);
		super.dispose();
	}
}
