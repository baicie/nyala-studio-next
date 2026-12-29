/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/nyalaObject.css';
import { $, append, clearNode, Dimension } from '../../../../../base/browser/dom.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { Radio } from '../../../../../base/browser/ui/radio/radio.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { localize } from '../../../../../nls.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import { ConfirmResult } from '../../../../../platform/dialogs/common/dialogs.js';
import { IEditorOptions } from '../../../../../platform/editor/common/editor.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { INyalaMetadataDescribeResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { asRuntimeError } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeRequest.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { IStorageService } from '../../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../../platform/theme/common/themeService.js';
import { EditorPane } from '../../../../browser/parts/editor/editorPane.js';
import { EditorInputCapabilities, IEditorOpenContext, IUntypedEditorInput } from '../../../../common/editor.js';
import { EditorInput, IEditorCloseHandler } from '../../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../../services/editor/common/editorGroupsService.js';
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { INyalaQueryExecutionService } from '../../query/common/nyalaQueryExecutionService.js';
import { INyalaObjectLocation, sameSession } from '../common/nyalaCatalog.js';
import { INyalaCatalog, INyalaConnectionService } from '../common/nyalaConnectionService.js';
import { NyalaObjectData, objectButton } from './nyalaObjectData.js';
import { NyalaObjectEditGrid, NyalaObjectReview } from './nyalaObjectEditGrid.js';
import { NyalaObjectEdits } from './nyalaObjectEdits.js';
import { objectStatistics, renderColumns, renderKeys } from './nyalaObjectStructure.js';

/** Object tabs are session-scoped and intentionally never serialized or auto-reconnected. */
export class NyalaObjectInput extends EditorInput {
	constructor(readonly location: INyalaObjectLocation, private readonly profileName: string, readonly edits?: NyalaObjectEdits) {
		super();
		if (edits) {
			this._register(edits);
			this._register(edits.onDidChangeDirty(() => this._onDidChangeDirty.fire()));
		}
	}

	override get capabilities(): EditorInputCapabilities { return super.capabilities | EditorInputCapabilities.Singleton; }
	override isDirty(): boolean { return !!this.edits?.dirty; }
	override readonly closeHandler: IEditorCloseHandler = {
		showConfirm: () => this.isDirty(),
		confirm: async editors => this.edits?.confirmDiscard(editors.flatMap(({ editor }) => editor instanceof NyalaObjectInput && editor.edits ? [editor.edits] : [])) ?? ConfirmResult.CANCEL,
	};

	override get typeId(): string { return 'nyala.object.input'; }
	override get resource(): undefined { return undefined; }
	override getName(): string { return this.location.name; }
	override getIcon(): ThemeIcon { return this.location.kind === 'view' ? Codicon.eye : Codicon.table; }
	override getDescription(): string {
		return this.location.schema ? localize('nyala.object.label', "{0} · {1}", this.profileName, this.location.schema) : this.profileName;
	}

	override getTitle(): string {
		return localize('nyala.object.title', "{0} · {1}", this.getDescription(), this.getName());
	}

	refersTo(location: INyalaObjectLocation): boolean {
		return (!location.kind || this.location.kind === location.kind) && this.location.name === location.name &&
			this.location.schema === location.schema && sameSession(this.location.handle, location.handle);
	}

	override matches(other: EditorInput | IUntypedEditorInput): boolean {
		return this === other || (other instanceof NyalaObjectInput && this.location.kind === other.location.kind && this.refersTo(other.location));
	}
}

const enum Section {
	Columns,
	Keys,
	DDL,
	Data,
}

export class NyalaObjectEditor extends EditorPane {
	static readonly ID = 'nyala.object.editor';
	private readonly listeners = this._register(new DisposableStore());
	private readonly sectionControls = this._register(new DisposableStore());
	private root!: HTMLElement;
	private title!: HTMLElement;
	private statistics!: HTMLElement;
	private body!: HTMLElement;
	private tabs!: Radio;
	private refresh!: Button;
	private metadata: INyalaMetadataDescribeResult | undefined;
	private catalog: INyalaCatalog | undefined;
	private version = 0;
	private column: string | undefined;
	private section = Section.Columns;

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetryService: ITelemetryService,
		@IThemeService themeService: IThemeService,
		@IStorageService storageService: IStorageService,
		@INyalaConnectionService private readonly connections: INyalaConnectionService,
		@INyalaQueryContextService private readonly contexts: INyalaQueryContextService,
		@INyalaQueryExecutionService private readonly executions: INyalaQueryExecutionService,
		@IClipboardService private readonly clipboard: IClipboardService,
		@IQuickInputService private readonly quickInput: IQuickInputService,
		@IContextMenuService private readonly contextMenus: IContextMenuService,
		@INotificationService private readonly notifications: INotificationService,
		@IInstantiationService private readonly instantiation: IInstantiationService,
	) {
		super(NyalaObjectEditor.ID, group, telemetryService, themeService, storageService);
	}

	protected override createEditor(parent: HTMLElement): void {
		this.root = append(parent, $('.nyala-object', { tabindex: -1, role: 'region', 'aria-label': localize('nyala.object.editor', "Database Object") }));
		const header = append(this.root, $('.nyala-object-header'));
		this.title = append(header, $('h2'));
		this.statistics = append(header, $('span.nyala-object-statistics'));
		const bar = append(this.root, $('.nyala-object-toolbar'));
		this.tabs = this._register(new Radio({
			className: 'segmented',
			arrowKeyBehavior: 'focus',
			ariaLabel: localize('nyala.object.sections', "Object sections"),
			items: [
				{ text: localize('nyala.object.columns', "Columns") },
				{ text: localize('nyala.object.keys', "Keys and Indexes") },
				{ text: localize('nyala.object.ddl', "DDL") },
				{ text: localize('nyala.object.data', "Data") },
			],
		}));
		append(bar, this.tabs.domNode);
		this._register(this.tabs.onDidSelect(section => {
			if (this.input instanceof NyalaObjectInput && this.input.edits?.draft) {
				this.tabs.setActiveItem(Section.Data);
				return;
			}
			this.section = section;
			this.renderSection();
		}));
		this.refresh = objectButton(this._store, bar, localize('nyala.object.refresh', "Refresh Structure"), () => {
			if (this.input instanceof NyalaObjectInput) {
				void this.read(this.input);
			}
		});
		this.body = append(this.root, $('.nyala-object-content'));
	}

	override async setInput(input: NyalaObjectInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		this.reset();
		await super.setInput(input, options, context, token);
		if (token.isCancellationRequested || this.input !== input || input.isDisposed()) {
			return;
		}
		this.listeners.add(this.connections.onDidChangeConnections(() => {
			if (this.catalog !== this.catalogFor(input)) {
				void this.read(input);
			}
		}));
		this.listeners.add(input.onWillDispose(() => this.reset()));
		const edits = input.edits;
		if (edits) {
			this.listeners.add(edits.onDidChange(() => this.read(input, edits.offsets)));
		}
		void this.read(input);
	}

	private catalogFor(input: NyalaObjectInput): INyalaCatalog | undefined {
		const { handle } = input.location;
		const row = this.connections.connections.find(state => state.profile.profileId === handle.profileId);
		if (row?.status === 'connected' && sameSession(handle, row.handle)) {
			return this.connections.catalog(handle.profileId);
		}
		return undefined;
	}

	private reset(): void {
		this.listeners.clear();
		this.resetContent();
		this.column = undefined;
		this.catalog = undefined;
		this.title.textContent = '';
	}

	private resetContent(): void {
		this.version++;
		this.metadata = undefined;
		this.sectionControls.clear();
		clearNode(this.body);
		this.section = Section.Columns;
		this.tabs.setActiveItem(this.section);
		this.tabs.setEnabled(false);
		this.refresh.enabled = false;
		this.statistics.textContent = '';
	}

	private async read(input: NyalaObjectInput, offsets?: readonly number[]): Promise<void> {
		this.resetContent();
		const version = this.version;
		const { handle, name, schema } = input.location;
		this.catalog = this.catalogFor(input);
		if (input.edits?.draft) {
			this.section = Section.Data;
			this.tabs.setActiveItem(this.section);
			this.title.textContent = localize('nyala.edit.title', "{0} · Table Draft", input.getTitle());
			const current = !!this.catalog && (!input.edits.sourceCatalog || this.catalog === input.edits.sourceCatalog);
			this.sectionControls.add(input.edits.preview
				? new NyalaObjectReview(this.body, input.edits, input.edits.draft, input.edits.preview, current)
				: new NyalaObjectEditGrid(this.body, input.edits, input.edits.draft, current));
			return;
		}
		this.title.textContent = localize('nyala.object.readOnly', "{0} · Read-only", input.getTitle());
		const message = append(this.body, $('p.nyala-object-hint', { role: 'status' }));
		if (!this.catalog) {
			message.textContent = localize('nyala.object.disconnected', "The original session is no longer available. Reopen this object from Connections.");
			return;
		}
		message.textContent = localize('nyala.object.loading', "Loading structure…");
		try {
			const metadata = await this.connections.describe(handle, { name, ...(schema !== undefined ? { schema } : {}) }, true);
			if (this.version !== version || this.input !== input || this.catalog !== this.catalogFor(input)) {
				return;
			}
			this.metadata = metadata;
			this.statistics.textContent = objectStatistics(metadata);
			this.tabs.setEnabled(true);
			if (offsets) {
				this.section = Section.Data;
				this.tabs.setActiveItem(this.section);
			}
			this.renderSection(offsets);
		} catch (error) {
			if (this.version === version && this.input === input) {
				const detail = asRuntimeError(error)?.data.safeDetail;
				message.textContent = detail ?? (error instanceof Error ? error.message : localize('nyala.object.failed', "Could not read the object structure."));
			}
		} finally {
			if (this.version === version && this.input === input) {
				this.refresh.enabled = true;
			}
		}
	}

	override clearInput(): void {
		this.reset();
		super.clearInput();
	}

	revealColumn(name: string): void {
		if (this.input instanceof NyalaObjectInput && this.input.edits?.draft) {
			return;
		}
		this.column = name;
		this.section = Section.Columns;
		this.tabs.setActiveItem(this.section);
		if (this.metadata) {
			this.renderSection();
		}
	}

	private renderSection(offsets?: readonly number[]): void {
		const input = this.input;
		const metadata = this.metadata;
		if (!(input instanceof NyalaObjectInput) || !metadata || !this.catalog || this.catalog !== this.catalogFor(input)) {
			return;
		}
		this.sectionControls.clear();
		clearNode(this.body);
		this.body.scrollTop = this.body.scrollLeft = 0;
		if (this.section === Section.Data) {
			const runtime = this.connections.runtimeState;
			const edits = runtime.supportsWrites && runtime.supportsBindings && runtime.supportsTransactions ? input.edits : undefined;
			this.sectionControls.add(new NyalaObjectData(this.body, input.location, metadata, this.catalog, this.instantiation, this.contexts, this.executions, this.clipboard, {
				contextMenus: this.contextMenus, quickInput: this.quickInput, notifications: this.notifications,
			}, edits, offsets));
			return;
		}
		const content = append(this.body, $('.nyala-object-structure', { tabindex: 0, role: 'region', 'aria-label': input.getName() }));
		if (this.section === Section.Columns) {
			if (metadata.details?.comment) {
				append(content, $('p.nyala-object-hint')).textContent = metadata.details.comment;
			}
			renderColumns(content, metadata, this.column);
		} else if (this.section === Section.Keys) {
			renderKeys(content, metadata.details);
		} else {
			const ddl = metadata.details?.ddl;
			if (!ddl) {
				append(content, $('p.nyala-object-hint')).textContent = localize('nyala.object.noDDL', "No definition is available for this object.");
				return;
			}
			const tools = append(content, $('.nyala-object-toolbar'));
			append(tools, $('span.nyala-object-hint')).textContent = metadata.details?.ddlSource === 'original'
				? localize('nyala.object.original', "Original definition")
				: localize('nyala.object.reconstructed', "Reconstructed from visible metadata. Review before use.");
			objectButton(this.sectionControls, tools, localize('nyala.object.copyDDL', "Copy DDL"), () => {
				void this.clipboard.writeText(ddl).catch(error => this.notifications.error(error));
			});
			append(content, $('pre.nyala-object-ddl')).textContent = ddl;
		}
	}

	override focus(): void {
		super.focus();
		if (this.metadata) {
			this.tabs.focusActiveItem();
		} else {
			this.root.focus();
		}
	}

	override layout(dimension: Dimension): void {
		this.root.style.width = dimension.width + 'px';
		this.root.style.height = dimension.height + 'px';
	}

	override dispose(): void {
		this.version++;
		super.dispose();
	}
}
