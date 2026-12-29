/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/nyalaSchema.css';
import { $, append, Dimension } from '../../../../../base/browser/dom.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { Emitter } from '../../../../../base/common/event.js';
import { MutableDisposable } from '../../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { localize } from '../../../../../nls.js';
import { ConfirmResult, IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IEditorOptions } from '../../../../../platform/editor/common/editor.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IStorageService } from '../../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../../browser/parts/editor/editorPane.js';
import { EditorInputCapabilities, IEditorOpenContext } from '../../../../common/editor.js';
import { EditorInput, IEditorCloseHandler } from '../../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../../services/editor/common/editorGroupsService.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { INyalaSchemaPreview, INyalaSchemaService, INyalaSchemaTarget, NyalaSchemaChange } from '../common/nyalaSchemaService.js';
import { NyalaSchemaDraft } from './nyalaSchemaDraft.js';
import { NyalaSchemaForm } from './nyalaSchemaForm.js';

interface IReview {
	readonly change: NyalaSchemaChange;
	readonly preview: INyalaSchemaPreview;
}

/** Keep the draft and pending approval on the input across tab and editor group changes. */
export class NyalaSchemaInput extends EditorInput {
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;
	private revision = 0;
	private request: CancellationTokenSource | undefined;
	private reviewing: IReview | undefined;
	private outcome: 'applied' | 'refreshFailed' | 'unknown' | undefined;
	private message: string | undefined;
	private model: NyalaSchemaDraft;

	constructor(
		readonly target: INyalaSchemaTarget,
		@INyalaSchemaService private readonly service: INyalaSchemaService,
		@IDialogService private readonly dialogs: IDialogService,
		@INotificationService private readonly notifications: INotificationService,
		@ILifecycleService lifecycle: ILifecycleService,
	) {
		super();
		this.model = new NyalaSchemaDraft(target);
		this._register(lifecycle.onBeforeShutdown(event => {
			if (this.isDirty()) {
				event.veto(this.confirmDiscard([this], false).then(result => result === ConfirmResult.CANCEL), 'veto.nyalaSchema');
			}
		}));
	}

	override get typeId(): string { return 'nyala.schema.input'; }
	override get capabilities(): EditorInputCapabilities { return super.capabilities | EditorInputCapabilities.Singleton; }
	override get resource(): undefined { return undefined; }
	override getName(): string { return localize('nyala.schema.editor', "Schema Designer"); }
	override getIcon(): ThemeIcon { return Codicon.table; }
	override getDescription(): string { return this.target.profileName; }
	override isDirty(): boolean { return this.revision > 0; }
	override readonly closeHandler: IEditorCloseHandler = {
		showConfirm: () => this.isDirty(),
		confirm: editors => this.confirmDiscard(editors.flatMap(({ editor }) => editor instanceof NyalaSchemaInput ? [editor] : []), true),
	};

	get draft(): NyalaSchemaDraft { return this.model; }
	get review(): IReview | undefined { return this.reviewing; }
	get status(): string | undefined { return this.message; }
	get state(): 'design' | 'previewing' | 'review' | 'applying' | 'applied' | 'refreshFailed' | 'unknown' {
		if (this.request) {
			return this.reviewing ? 'applying' : 'previewing';
		}
		return this.outcome ?? (this.reviewing ? 'review' : 'design');
	}

	modified(): void {
		this.message = undefined;
		if (++this.revision === 1) {
			this._onDidChangeDirty.fire();
		}
	}

	async preview(): Promise<void> {
		if (this.isDisposed() || this.state !== 'design') {
			return;
		}
		this.modified();
		const request = this.request = new CancellationTokenSource();
		this.changed.fire();
		try {
			const change = this.model.build();
			const preview = await this.service.preview(this.target, change, request.token);
			if (!request.token.isCancellationRequested && !this.isDisposed()) {
				this.reviewing = { change, preview };
			}
		} catch (error) {
			if (!request.token.isCancellationRequested) {
				this.message = error instanceof Error ? error.message : localize('nyala.schema.previewFailed', "Unable to preview this change.");
			}
		} finally {
			this.finish(request);
		}
	}

	cancelPreview(): void {
		if (this.state === 'previewing') {
			this.request?.cancel();
		}
	}

	back(): void {
		if (this.state === 'review') {
			this.reviewing = undefined;
			this.changed.fire();
		}
	}

	async apply(review: IReview, acknowledged: boolean, name: string): Promise<void> {
		if (this.isDisposed() || this.state !== 'review' || review !== this.reviewing ||
			!acknowledged || (review.preview.destructive && name !== review.change.table)) {
			return;
		}
		const request = this.request = new CancellationTokenSource();
		this.changed.fire();
		try {
			const result = await this.service.apply(this.target, review.change, review.preview, request.token);
			if (result === 'cancelled') {
				this.reviewing = undefined;
				this.message = localize('nyala.schema.cancelled', "Change not authorized. Check the target and preview the SQL again.");
			} else {
				this.outcome = result;
				if (result !== 'unknown') {
					this.revision = 0;
					this._onDidChangeDirty.fire();
				}
			}
		} catch (error) {
			this.reviewing = undefined;
			this.message = error instanceof Error ? error.message : localize('nyala.schema.failed', "Could not apply the change. Check the object before proceeding.");
		} finally {
			this.finish(request);
		}
	}

	private finish(request: CancellationTokenSource): void {
		this.request = undefined;
		request.dispose();
		if (!this.isDisposed()) {
			this.changed.fire();
		}
	}

	reset(): void {
		if (!this.request && !this.isDirty()) {
			this.reviewing = undefined;
			this.outcome = undefined;
			this.model = new NyalaSchemaDraft({ ...this.target, schema: this.model.schema, table: undefined, column: undefined, name: undefined, kind: undefined, operation: 'createTable' });
			this.changed.fire();
		}
	}

	private async confirmDiscard(inputs: readonly NyalaSchemaInput[], clear: boolean): Promise<ConfirmResult> {
		if (inputs.some(input => input.request)) {
			this.notifications.warn(localize('nyala.schema.wait', "Wait for the schema operation to finish before closing."));
			return ConfirmResult.CANCEL;
		}
		const revisions = inputs.map(input => input.revision);
		if (inputs.some(input => input.isDirty())) {
			try {
				const result = await this.dialogs.confirm({
					type: 'warning',
					custom: true,
					message: localize('nyala.schema.discardQuestion', "Discard schema drafts?"),
					detail: inputs.some(input => input.outcome === 'unknown')
						? localize('nyala.schema.unknown', "The outcome is unknown. Verify the object in a separate session before making any other changes. Closing this draft will not undo database changes.")
						: localize('nyala.schema.discardDetail', "Schema drafts are only kept in this window. Discarding a draft will not undo database changes."),
					primaryButton: localize('nyala.schema.discard', "Discard Drafts"),
					cancelButton: localize('nyala.schema.keep', "Keep Editing"),
				});
				if (!result.confirmed) {
					return ConfirmResult.CANCEL;
				}
			} catch {
				return ConfirmResult.CANCEL;
			}
		}
		if (inputs.some((input, i) => input.request || input.revision !== revisions[i])) {
			return ConfirmResult.CANCEL;
		}
		if (clear) {
			for (const input of inputs) {
				input.revision = 0;
				input._onDidChangeDirty.fire();
				input.reset();
			}
		}
		return ConfirmResult.DONT_SAVE;
	}

	override dispose(): void {
		this.request?.dispose(true);
		super.dispose();
	}
}

export class NyalaSchemaEditor extends EditorPane {
	static readonly ID = 'nyala.schema.editor';
	private readonly form = this._register(new MutableDisposable<NyalaSchemaForm>());
	private root!: HTMLElement;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
	) {
		super(NyalaSchemaEditor.ID, group, telemetryService, themeService, storageService);
	}

	protected override createEditor(parent: HTMLElement): void {
		this.root = append(parent, $('.nyala-schema', { role: 'region', 'aria-label': localize('nyala.schema.editor', "Schema Designer"), tabindex: -1 }));
	}

	override async setInput(input: NyalaSchemaInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		this.form.clear();
		await super.setInput(input, options, context, token);
		if (!token.isCancellationRequested && this.input === input && !input.isDisposed()) {
			this.form.value = new NyalaSchemaForm(this.root, input);
		}
	}

	override clearInput(): void {
		this.form.clear();
		super.clearInput();
	}

	override focus(): void {
		super.focus();
		this.form.value?.focus();
	}

	override layout(dimension: Dimension): void {
		this.root.style.width = dimension.width + 'px';
		this.root.style.height = dimension.height + 'px';
	}
}
