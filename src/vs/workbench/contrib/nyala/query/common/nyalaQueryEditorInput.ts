/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The editor input of one Nyala query tab (N-202). It owns nothing but identity:
//
//   - identity is `queryId`, exposed as the URI `nyala-query://local/<queryId>`;
//   - the text model and the query context belong to the query's `NyalaQueryDocument`, which this
//     input holds a reference to; two inputs for the same query therefore share both, and closing
//     one of them never destroys what the other is still using;
//   - the execution target lives in that context, never in this input and never in a global
//     "current connection".
//
// The URI carries the query id and nothing else. It is visible in the tab, the window title and
// any serialized layout, so it must not contain a path, a connection string, a user name, a
// password or a token (ADR 0007).

import { DisposableStore, IDisposable } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { localize } from '../../../../../nls.js';
import { IFileDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { EditorInputCapabilities, GroupIdentifier, IRevertOptions, ISaveOptions, IUntypedEditorInput, SaveReason, Verbosity } from '../../../../common/editor.js';
import { EditorInput, IEditorCloseHandler } from '../../../../common/editor/editorInput.js';
import { NyalaQueryContext } from './nyalaQueryContext.js';
import { NyalaQueryDocument } from './nyalaQueryDocument.js';
import { INyalaQueryDocumentService } from './nyalaQueryDocumentService.js';
import { NYALA_QUERY_EDITOR_ID } from './nyalaQueryResource.js';

/**
 * One query tab. The text and the context come from the window's document service, so a second tab
 * for the same query shares them and a different query shares nothing.
 */
export class NyalaQueryEditorInput extends EditorInput {

	static readonly ID = NYALA_QUERY_EDITOR_ID;

	override get typeId(): string {
		return NyalaQueryEditorInput.ID;
	}

	override get editorId(): string | undefined {
		return NyalaQueryEditorInput.ID;
	}

	override readonly resource: URI;

	/** The query's shared model and context. Never disposed by this input directly. */
	readonly document: NyalaQueryDocument;

	override get capabilities(): EditorInputCapabilities {
		return this.document.fileResource ? EditorInputCapabilities.None : EditorInputCapabilities.Untitled;
	}

	override readonly closeHandler: IEditorCloseHandler = {
		showConfirm: () => this.isDirty(),
		confirm: editors => this.dialogs.showSaveConfirm(editors.map(({ editor }) => editor.getName())),
	};

	private readonly documentListeners = this._register(new DisposableStore());
	private readonly reference: IDisposable;

	constructor(
		readonly queryId: string,
		label: string | undefined,
		@INyalaQueryDocumentService private readonly documentService: INyalaQueryDocumentService,
		@IFileDialogService private readonly dialogs: IFileDialogService,
	) {
		super();
		this.document = documentService.get(queryId, label);
		this.resource = this.document.resource;
		this.reference = this.document.acquire();
		// Dirty state is a property of the shared text, so every input of the query hears about it.
		this.documentListeners.add(this.document.onDidChangeText(() => this._onDidChangeDirty.fire()));
		// The label names the connection, so every input of the query must repaint when the shared
		// binding changes — including a switch that only makes the tab temporarily unbound.
		this.documentListeners.add(this.document.onDidChangeBinding(() => this._onDidChangeLabel.fire()));
		this.documentListeners.add(this.document.onDidChangeFile(() => {
			this._onDidChangeLabel.fire();
			this._onDidChangeCapabilities.fire();
		}));
	}

	override getName(): string {
		return this.document.name;
	}

	override getDescription(verbosity = Verbosity.MEDIUM): string | undefined {
		const context = this.document.context;
		if (context.bindingState === 'switching') {
			return verbosity === Verbosity.SHORT
				? undefined
				: localize('nyala.query.switching', 'connecting to {0}…', context.switchingTo ?? '');
		}
		const binding = context.binding;
		if (!binding) {
			return verbosity === Verbosity.SHORT ? undefined : localize('nyala.query.unbound', 'no connection');
		}
		return binding.profileName;
	}

	override getTitle(verbosity: Verbosity = Verbosity.MEDIUM): string {
		const description = this.getDescription(verbosity);
		return description ? `${this.getName()} • ${description}` : this.getName();
	}

	override isDirty(): boolean {
		return !this.document.isDisposed && this.document.isDirty;
	}

	/** Read restored files lazily, before attaching an editable model to the pane. */
	override async resolve(): Promise<null> {
		const resource = this.document.fileResource;
		if (resource && !this.document.file) {
			await this.documentService.openFile(resource, this.document);
		}
		return null;
	}

	/** The model of this query, shared with every other input for it. */
	getModel(): ITextModel {
		return this.document.getModel();
	}

	/** The execution target of this query, shared with every other input for it. */
	getContext(): NyalaQueryContext {
		return this.document.context;
	}

	/** Replaces the whole text with a clean baseline, e.g. a generated SELECT. */
	setText(text: string): void {
		this.document.setText(text);
	}

	/** Marks the current text as the saved one; both inputs of the query become clean. */
	markSaved(): void {
		this.document.markSaved();
	}

	/** Whether the text differs from the last saved state (always false for a brand new model). */
	get hasUnsavedText(): boolean {
		return this.isDirty();
	}

	override async save(group: GroupIdentifier, options?: ISaveOptions): Promise<EditorInput | undefined> {
		if (options?.reason !== undefined && options.reason !== SaveReason.EXPLICIT) {
			return undefined;
		}
		return await this.documentService.save(this.document, false) ? this : undefined;
	}

	override async saveAs(group: GroupIdentifier, options?: ISaveOptions): Promise<EditorInput | undefined> {
		return await this.documentService.save(this.document, true) ? this : undefined;
	}

	/** Restores the text the tab had when it was opened (or last marked saved). */
	override async revert(group: GroupIdentifier, options?: IRevertOptions): Promise<void> {
		this.document.revert();
	}

	override matches(otherInput: EditorInput | IUntypedEditorInput): boolean {
		// Two objects for the same query URI are the same tab; `super` compares untyped inputs by
		// canonical resource, and a second input for the same id is the same query by definition.
		if (otherInput === this || super.matches(otherInput)) {
			return true;
		}
		return otherInput instanceof NyalaQueryEditorInput && otherInput.queryId === this.queryId;
	}

	/**
	 * Gives up this tab's reference. The shared model and context are destroyed only when the last
	 * input for the query lets go, so closing one of two tabs leaves the other fully usable.
	 */
	override dispose(): void {
		this.documentListeners.clear();
		this.reference.dispose();
		super.dispose();
	}
}
