/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Emitter } from '../../../../../base/common/event.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { ConfirmResult, IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { INyalaWriteService } from '../../query/common/nyalaWrites.js';
import type { INyalaCatalog } from '../common/nyalaConnectionService.js';
import { INyalaRowChange, NyalaGridDraft } from '../common/nyalaGridDraft.js';

/** Owned by the editor input. Group changes may dispose the pane while a draft or a commit is active. */
export class NyalaObjectEdits extends Disposable {
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;
	private readonly dirtyChanged = this._register(new Emitter<void>());
	readonly onDidChangeDirty = this.dirtyChanged.event;
	private model: NyalaGridDraft | undefined;
	private catalog: INyalaCatalog | undefined;
	private reviewing: { revision: number; changes: readonly INyalaRowChange[] } | undefined;
	private request: CancellationTokenSource | undefined;
	private uncertain = false;
	private history: readonly number[] = [0];
	private batchSize = 100;
	private error: string | undefined;
	cursor = { row: 0, column: 0 };

	constructor(
		@INyalaWriteService private readonly writes: INyalaWriteService,
		@IDialogService private readonly dialogs: IDialogService,
		@INotificationService private readonly notifications: INotificationService,
		@ILifecycleService lifecycle: ILifecycleService,
	) {
		super();
		this._register(lifecycle.onBeforeShutdown(event => {
			if (this.dirty) {
				event.veto(this.confirmDiscard([this], false).then(result => result === ConfirmResult.CANCEL), 'veto.nyalaGrid');
			}
		}));
	}

	get sourceCatalog(): INyalaCatalog | undefined { return this.catalog; }
	get draft(): NyalaGridDraft | undefined { return this.model; }
	get offsets(): readonly number[] { return this.history; }
	get pageSize(): number { return this.batchSize; }
	get dirty(): boolean { return !!this.model?.count; }
	get preview(): readonly INyalaRowChange[] | undefined { return this.reviewing?.changes; }
	get busy(): boolean { return !!this.request; }
	get unknown(): boolean { return this.uncertain; }
	get problem(): string | undefined { return this.error; }

	start(draft: NyalaGridDraft, offsets: readonly number[], catalog?: INyalaCatalog, pageSize = 100): void {
		if (!this.model && !this._store.isDisposed) {
			this.catalog = catalog;
			this.model = draft;
			this.cursor = { row: 0, column: 0 };
			this.history = offsets.slice();
			this.batchSize = pageSize;
			// An import arrives populated, before a grid input can emit its first edit.
			if (this.dirty) {
				this.dirtyChanged.fire();
			}
			this.changed.fire();
		}
	}

	change(edit: (draft: NyalaGridDraft) => void): void {
		if (this.model && !this.reviewing) {
			const wasDirty = this.dirty;
			edit(this.model);
			if (this.dirty !== wasDirty) {
				this.dirtyChanged.fire();
			}
		}
	}

	review(): void {
		if (this.model && this.dirty && !this.reviewing) {
			this.reviewing = { revision: this.model.revision, changes: this.model.preview() };
			this.changed.fire();
		}
	}

	back(): void {
		if (this.reviewing && !this.request && !this.uncertain) {
			this.reviewing = undefined;
			this.error = undefined;
			this.changed.fire();
		}
	}

	async apply(): Promise<void> {
		const review = this.reviewing;
		if (!review || !this.model || review.revision !== this.model.revision || this.request || this.uncertain || this._store.isDisposed) {
			return;
		}
		const handle = this.model.location.handle;
		const request = this.request = new CancellationTokenSource();
		this.error = undefined;
		this.changed.fire();
		try {
			const result = await this.writes.applyGrid(handle, review.changes.map(change => change.statement), request.token, this.catalog);
			this.uncertain = result === 'unknown';
			if (result === 'committed') {
				this.clear();
				this.notifications.info(localize('nyala.edit.committed', "Table changes committed. Rows affected: {0}.", review.changes.length));
			}
		} catch (error) {
			this.error = error instanceof Error ? error.message : localize('nyala.edit.failed', "Could not apply the changes. Your draft is still available.");
		} finally {
			this.request = undefined;
			request.dispose();
			this.changed.fire();
		}
	}

	async confirmDiscard(inputs: readonly NyalaObjectEdits[] = [this], clear = true): Promise<ConfirmResult> {
		const snapshots = inputs.map(input => ({ input, draft: input.model, revision: input.model?.revision }));
		if (inputs.some(input => input.busy)) {
			this.notifications.warn(localize('nyala.edit.wait', "Wait for the table changes to finish before closing."));
			return ConfirmResult.CANCEL;
		}
		if (inputs.some(input => input.dirty)) {
			try {
				const result = await this.dialogs.confirm({
					type: 'warning',
					custom: true,
					message: localize('nyala.edit.confirmDiscard', "Discard uncommitted table changes?"),
					detail: localize('nyala.edit.localOnly', "Table drafts are only kept in this window. Discarding a draft does not undo database changes."),
					primaryButton: localize('nyala.edit.discard', "Discard Draft"),
					cancelButton: localize('nyala.edit.keep', "Keep Editing"),
				});
				if (!result.confirmed) {
					return ConfirmResult.CANCEL;
				}
			} catch {
				return ConfirmResult.CANCEL;
			}
		}
		if (snapshots.some(({ input, draft, revision }) => input.busy || input.model !== draft || input.model?.revision !== revision)) {
			return ConfirmResult.CANCEL;
		}
		// Window shutdown can still be vetoed by another editor. Keep the drafts until disposal.
		if (clear) {
			for (const input of inputs) {
				input.clear();
				input.changed.fire();
			}
		}
		return ConfirmResult.DONT_SAVE;
	}

	private clear(): void {
		const dirty = this.dirty;
		this.model = undefined;
		this.catalog = undefined;
		this.reviewing = undefined;
		this.uncertain = false;
		this.error = undefined;
		if (dirty) {
			this.dirtyChanged.fire();
		}
	}

	override dispose(): void {
		this.request?.cancel();
		this.clear();
		super.dispose();
	}
}
