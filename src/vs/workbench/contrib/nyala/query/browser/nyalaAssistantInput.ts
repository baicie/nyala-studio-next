/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../../base/common/async.js';
import { CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Emitter } from '../../../../../base/common/event.js';
import { isWindows } from '../../../../../base/common/platform.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { localize } from '../../../../../nls.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { INyalaConnectionService } from '../../connections/common/nyalaConnectionService.js';
import { AssistantTask, INyalaAssistantReview, INyalaProposal, reviewAssistantEvidence, usesAssistantTables } from '../common/nyalaAssistant.js';
import { describeAssistantTable, INyalaAssistantTable, listAssistantTables } from '../common/nyalaAssistantEvidence.js';
import { INyalaPlanAnalysis } from '../common/nyalaPlanAnalysis.js';
import { NyalaQueryEditorInput } from '../common/nyalaQueryEditorInput.js';
import { INyalaQueryExecutionService } from '../common/nyalaQueryExecutionService.js';
import { INyalaQueryResultsService } from '../common/nyalaQueryResultsService.js';
import type { NyalaSqlDialect } from '../common/nyalaSqlStatements.js';
import { NyalaAssistantGrant } from './nyalaAssistantGrant.js';

/** One ephemeral review per source. It neither owns the source document nor acquires a database lease. */
export class NyalaAssistantInput extends EditorInput {
	static readonly ID = 'workbench.editor.nyalaAssistant';
	override readonly resource = undefined;
	override get typeId(): string { return NyalaAssistantInput.ID; }
	override getName(): string { return localize('nyala.assistant.name', "SQL Assistant"); }
	override getDescription(): string { return this.source.getName(); }

	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;
	private readonly textChanged = this._register(new Emitter<'question' | 'draft'>());
	readonly onDidChangeText = this.textChanged.event;
	private operation = new CancellationTokenSource();
	private grant: NyalaAssistantGrant | undefined;
	private readonly expiry = this._register(new RunOnceScheduler(() => this.revoke(localize('nyala.assistant.expired', "Authorization expired.")), 0));
	private cleanup = Promise.resolve();
	private selection = '';
	closed = false;
	task: AssistantTask = 'optimize';
	target: NyalaSqlDialect = 'postgresql';
	question = '';
	tables: readonly { readonly schema?: string; readonly name: string }[] = [];
	baseline: INyalaPlanAnalysis | undefined;
	review: INyalaAssistantReview | undefined;
	proposal: INyalaProposal | undefined;
	draft: string | undefined;
	message = '';
	busy = false;
	get shared(): boolean { return !!this.grant; }
	get dialect(): NyalaSqlDialect { return this.source.getContext().binding?.driver ?? 'sqlite'; }

	constructor(
		readonly source: NyalaQueryEditorInput,
		@INyalaConnectionService private readonly connections: INyalaConnectionService,
		@INyalaQueryExecutionService private readonly executions: INyalaQueryExecutionService,
		@INyalaQueryResultsService private readonly results: INyalaQueryResultsService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
		@IEditorService private readonly editors: IEditorService,
		@IQuickInputService private readonly quickInput: IQuickInputService,
		@IDialogService private readonly dialogs: IDialogService,
		@IClipboardService private readonly clipboard: IClipboardService,
		@INotificationService private readonly notifications: INotificationService,
		@ILifecycleService lifecycle: ILifecycleService,
	) {
		super();
		this.target = this.dialect === 'postgresql' ? 'sqlite' : 'postgresql';
		this._register(source.document.onDidChangeText(() => {
			this.selection = '';
			if (this.busy || this.review || this.message) {
				this.invalidate();
			}
		}));
		this._register(source.document.onDidChangeBinding(() => this.resetSession()));
		this._register(source.onWillDispose(() => {
			this.closed = true;
			this.resetSession();
		}));
		this._register(connections.onDidChangeRuntime(() => {
			if (!this.current()) {
				this.resetSession();
			}
		}));
		this._register(executions.onDidChangeExecution(record => {
			if (record.snapshot.queryId === source.queryId && (this.review || this.busy)) {
				this.invalidate();
			}
		}));
		this._register(lifecycle.onWillShutdown(event => {
			this.invalidate();
			event.join(this.cleanup, { id: NyalaAssistantInput.ID, label: this.getName() });
		}));
	}

	private current(): boolean {
		const context = this.source.getContext();
		return !this.closed && !this.isDisposed() && !this.source.isDisposed() && context.transactionState === 'idle' && context.isBindingCurrent(this.connections.runtimeState);
	}

	private resetSession(): void {
		this.tables = [];
		this.selection = this.question = '';
		this.baseline = undefined;
		this.target = this.dialect === 'postgresql' ? 'sqlite' : 'postgresql';
		this.invalidate();
	}

	/** Update split views without re-rendering or moving the caret in the active pane. */
	editText(field: 'question' | 'draft', value: string): void {
		if (this[field] !== value) {
			this[field] = value;
			this.textChanged.fire(field);
		}
	}

	select(text: string): void {
		if (text !== this.selection) {
			this.selection = text;
			if (this.task === 'translate') {
				this.invalidate();
			}
		}
	}

	private removeGrant(): void {
		this.expiry.cancel();
		const grant = this.grant;
		this.grant = undefined;
		if (grant) {
			this.cleanup = Promise.all([this.cleanup, grant.revoke()]).then(() => undefined, () => {
				this.notifications.warn(localize('nyala.assistant.cleanup', "Could not delete the SQL Assistant snapshot. Remove its folder under nyala-assistant in the application data directory."));
			});
		}
	}

	revoke(message = localize('nyala.assistant.revoked', "Authorization revoked. Already shared data cannot be recalled.")): void {
		this.operation.dispose(true);
		this.operation = new CancellationTokenSource();
		this.busy = false;
		this.removeGrant();
		this.message = message;
		this.changed.fire();
	}

	invalidate(): void {
		this.review = this.proposal = this.draft = undefined;
		this.revoke('');
	}

	async prepare(pickTables: boolean): Promise<void> {
		this.invalidate();
		const binding = this.source.getContext().binding;
		if (!binding || !this.current()) {
			this.message = localize('nyala.assistant.sessionRequired', "Open a connected query tab and finish any transaction first.");
			this.changed.fire();
			return;
		}
		const token = this.operation.token;
		this.busy = true;
		this.changed.fire();
		try {
			if (pickTables) {
				const choices = await listAssistantTables(this.connections, binding, token);
				if (!choices.length) {
					throw new Error(localize('nyala.assistant.noTables', "No eligible tables in the first catalog page. Refresh the connection tree and try again."));
				}
				const items = choices.map(table => ({
					table, label: table.schema ? table.schema + '.' + table.name : table.name,
					picked: this.tables.some(t => t.name === table.name && t.schema === table.schema)
				}));
				const picks = await this.quickInput.pick(items, { canPickMany: true, placeHolder: localize('nyala.assistant.pick', "Choose up to three tables from the first catalog page") }, token);
				if (picks && !token.isCancellationRequested) {
					if (picks.length > 3) {
						throw new Error(localize('nyala.assistant.tooMany', "Choose at most three tables."));
					}
					this.tables = picks.map(p => p.table);
				}
				return;
			}
			const tables: INyalaAssistantTable[] = [];
			if (usesAssistantTables(this.task)) {
				for (const table of this.tables) {
					tables.push(await describeAssistantTable(this.connections, binding, table, token));
				}
			}
			if (!token.isCancellationRequested && this.current()) {
				const queryId = this.source.queryId;
				const model = this.source.getModel();
				const sql = this.task === 'translate' ? this.selection || (model.getValueLength() <= 65536 ? model.getValue() : '') : '';
				this.review = reviewAssistantEvidence({
					task: this.task, target: this.target, question: this.question, queryId, sql, tables, binding,
					record: this.executions.getExecution(queryId), results: this.results.get(queryId), baseline: this.baseline
				});
				this.draft = this.review.analysis?.indexSql;
			}
		} catch (error) {
			if (!token.isCancellationRequested) {
				this.message = error instanceof Error ? error.message : localize('nyala.assistant.cannotPrepare', "Could not prepare this evidence.");
			}
		} finally {
			if (!token.isCancellationRequested) {
				this.busy = false;
				this.changed.fire();
			}
		}
	}

	pin(): void {
		this.baseline = this.review?.analysis;
		this.message = localize('nyala.assistant.pinned', "Baseline saved for this session. Run another plan in the source tab, then preview again to compare.");
		this.changed.fire();
	}

	async share(): Promise<void> {
		const review = this.review;
		if (!review || !this.current() || this.busy || this.grant) {
			return;
		}
		const token = this.operation.token;
		const { confirmed } = await this.dialogs.confirm({
			type: 'warning',
			message: localize('nyala.assistant.confirm', "Share the reviewed evidence with Codex?"),
			detail: localize('nyala.assistant.confirmDetail', "Nyala will save the question and displayed evidence in local application data for up to 15 minutes and copy a terminal command. Running it sends the snapshot to your Codex provider. Names, SQL structure and your question may be sensitive. A crash may leave an expired copy on disk. The assistant cannot run SQL."),
			primaryButton: localize('nyala.assistant.confirmButton', "Authorize and Copy Command")
		});
		if (!confirmed || token.isCancellationRequested || !this.current() || this.shared) {
			return;
		}
		this.busy = true;
		this.changed.fire();
		try {
			const grant = this.grant = this.instantiation.createInstance(NyalaAssistantGrant, review.request);
			const command = await grant.issue();
			if (!token.isCancellationRequested) {
				this.expiry.schedule(Math.max(0, grant.expiresAt - Date.now()));
				await this.clipboard.writeText(command);
			}
			if (!token.isCancellationRequested) {
				this.message = localize('nyala.assistant.copied', "Run the copied command in {0} within 15 minutes, then check the response here. Requires a signed-in Codex CLI.", isWindows ? 'PowerShell 7.3+' : 'Terminal');
			}
		} catch {
			if (!token.isCancellationRequested) {
				this.removeGrant();
				this.message = localize('nyala.assistant.shareFailed', "Could not create a local grant. Check the installed Nyala runtime and clipboard access.");
			}
		} finally {
			if (!token.isCancellationRequested) {
				this.busy = false;
				this.changed.fire();
			}
		}
	}

	async check(): Promise<void> {
		const token = this.operation.token;
		const grant = this.grant;
		if (!grant || !this.current() || this.busy) {
			return;
		}
		this.busy = true;
		this.changed.fire();
		try {
			const proposal = await grant.read(token);
			if (!token.isCancellationRequested) {
				if (!proposal) {
					this.message = localize('nyala.assistant.waiting', "Waiting for a proposal. Finish the Codex command and check again.");
					return;
				}
				this.proposal = proposal;
				// A late or text-only answer must never overwrite edits to a local candidate.
				if (proposal.sql && (this.draft === undefined || this.draft === this.review?.analysis?.indexSql)) {
					this.draft = proposal.sql;
				}
				this.removeGrant();
				this.message = localize('nyala.assistant.received', "Response received. Authorization closed. Review citations and risks before using any SQL.");
			}
		} catch {
			if (!token.isCancellationRequested) {
				this.removeGrant();
				this.message = localize('nyala.assistant.invalidReply', "Response rejected. Recheck the evidence and authorize a new request.");
			}
		} finally {
			if (!token.isCancellationRequested) {
				this.busy = false;
				this.changed.fire();
			}
		}
	}

	discard(): void {
		this.proposal = this.draft = undefined;
		this.revoke(localize('nyala.assistant.discarded', "Draft discarded."));
	}

	async openDraft(draft = this.draft): Promise<void> {
		if (!draft?.trim() || !this.current()) {
			return;
		}
		const input = this.instantiation.createInstance(NyalaQueryEditorInput, generateUuid(), localize('nyala.assistant.draftName', "SQL Draft"));
		input.getModel().setValue(draft);
		try {
			if (await this.editors.openEditor(input, { pinned: true })) {
				return;
			}
		} catch {
			// Leave the original proposal available for review.
		}
		input.dispose();
		this.notifications.warn(localize('nyala.assistant.cannotOpen', "Could not open the SQL draft."));
	}

	override dispose(): void {
		this.operation.dispose(true);
		this.removeGrant();
		super.dispose();
	}
}
