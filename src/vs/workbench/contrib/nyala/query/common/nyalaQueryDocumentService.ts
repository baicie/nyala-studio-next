/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// One `NyalaQueryDocument` per query id for the window's lifetime (N-202). Two inputs for the same
// query get the same document, so they share the text model and the binding without either of them
// owning either; two different query ids never share anything.
//
// The service itself does not keep a document alive: it holds the registry entry only. The document
// disposes itself when the last input releases it, and the registry entry is dropped then, so a
// later open of the same query starts with a new, empty model.

import { Sequencer } from '../../../../../base/common/async.js';
import { CancellationError } from '../../../../../base/common/errors.js';
import { isValidBasename } from '../../../../../base/common/extpath.js';
import { Disposable, DisposableMap, DisposableStore, IDisposable } from '../../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../../base/common/network.js';
import { basename, extname, joinPath } from '../../../../../base/common/resources.js';
import { URI } from '../../../../../base/common/uri.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { ILanguageService } from '../../../../../editor/common/languages/language.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
import { localize } from '../../../../../nls.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { ConfirmResult, IFileDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IEnvironmentService } from '../../../../../platform/environment/common/environment.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IUriIdentityService } from '../../../../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkspaceContextService, WorkbenchState } from '../../../../../platform/workspace/common/workspace.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { ITextFileService } from '../../../../services/textfile/common/textfiles.js';
import { IWorkingCopyBackupService } from '../../../../services/workingCopy/common/workingCopyBackup.js';
import { INyalaQueryContextService } from './nyalaQueryContext.js';
import { NyalaQueryDocument } from './nyalaQueryDocument.js';
import { NYALA_RESTORE_DRAFTS, NyalaQueryDrafts } from './nyalaQueryDrafts.js';

export const INyalaQueryDocumentService = createDecorator<INyalaQueryDocumentService>('nyalaQueryDocumentService');

export interface INyalaQueryDocumentService {
	readonly _serviceBrand: undefined;
	readonly drafts: NyalaQueryDrafts;

	/**
	 * The document of a query, created on first use. The caller must `acquire()` it (the editor
	 * input does so in its constructor) and release the returned handle when it stops showing the
	 * query; a document nobody acquired lives until the window closes.
	 */
	get(queryId: string, label?: string): NyalaQueryDocument;

	/** The document, if this window currently has that query open. */
	peek(queryId: string): NyalaQueryDocument | undefined;

	restoreFile(resource: URI): NyalaQueryDocument;
	openFile(resource: URI, restoring?: NyalaQueryDocument): Promise<NyalaQueryDocument>;
	save(document: NyalaQueryDocument, saveAs: boolean): Promise<boolean>;
}

export class NyalaQueryDocumentService extends Disposable implements INyalaQueryDocumentService {

	declare readonly _serviceBrand: undefined;

	readonly drafts: NyalaQueryDrafts;
	private readonly documents = new Map<string, NyalaQueryDocument>();
	private readonly fileOperations = new Sequencer();
	private discardOnShutdown: readonly NyalaQueryDocument[] = [];
	private nextQueryNumber = 1;
	/**
	 * One disposal listener per live document, removed as soon as that document is disposed. It has
	 * to be removed, not only registered: a `DisposableStore` would otherwise keep a subscription
	 * for every query ever opened in this window, and closing and reopening queries would grow it
	 * without bound.
	 */
	private readonly documentListeners = this._register(new DisposableMap<string, IDisposable>());

	constructor(
		@IModelService private readonly modelService: IModelService,
		@ILanguageService private readonly languageService: ILanguageService,
		@INyalaQueryContextService private readonly contextService: INyalaQueryContextService,
		@IFileDialogService private readonly dialogs: IFileDialogService,
		@ITextFileService private readonly files: ITextFileService,
		@IUriIdentityService private readonly uriIdentity: IUriIdentityService,
		@ILifecycleService lifecycle: ILifecycleService,
		@INotificationService private readonly notifications: INotificationService,
		@IEnvironmentService environment: IEnvironmentService,
		@IWorkspaceContextService workspace: IWorkspaceContextService,
		@IFileService fileService: IFileService,
		@IConfigurationService configuration: IConfigurationService,
		@IWorkingCopyBackupService backups: IWorkingCopyBackupService,
	) {
		super();
		const directory = joinPath(environment.workspaceStorageHome, workspace.getWorkspace().id, 'nyala-query-drafts');
		const emptyWindowBackups = workspace.getWorkbenchState() === WorkbenchState.EMPTY ? backups : undefined;
		this.drafts = this._register(new NyalaQueryDrafts(directory, fileService, this.notifications, emptyWindowBackups));
		const configure = () => {
			void this.drafts.setEnabled(configuration.getValue<boolean>(NYALA_RESTORE_DRAFTS) === true).catch(() => {
				this.notifications.error(localize('nyala.query.disableFailed', 'SQL draft recovery is off, but local drafts could not be deleted. Try clearing them again.'));
			});
		};
		configure();
		this._register(configuration.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration(NYALA_RESTORE_DRAFTS)) {
				configure();
			}
		}));
		// Query text is intentionally outside the Workbench hot-exit backup store.
		this._register(contextService.transactions.onDidNotify(message => notifications.warn(message)));
		this._register(lifecycle.onWillShutdown(event => event.join(contextService.transactions.shutdown(), {
			id: 'nyala.query.transactions', label: localize('nyala.tx.shutdown', "Closing read-only transactions")
		})));
		this._register(lifecycle.onBeforeShutdown(event => event.veto(this.confirmShutdown(), 'veto.nyalaQuery')));
		this._register(lifecycle.onShutdownVeto(() => this.discardOnShutdown = []));
		this._register(lifecycle.onWillShutdown(event => event.join(this.drafts.shutdown(this.discardOnShutdown), {
			id: 'nyala.query.drafts', label: localize('nyala.query.flushDrafts', 'Saving SQL drafts')
		})));
	}

	private async confirmShutdown(): Promise<boolean> {
		this.discardOnShutdown = [];
		if (this.contextService.transactions.controlPending) {
			this.notifications.warn(localize('nyala.tx.controlPending', "Wait for the transaction request to finish before closing this window."));
			return true;
		}
		await this.drafts.flush();
		const needsSave = (document: NyalaQueryDocument) => document.isDirty && !this.drafts.isBackedUp(document);
		const dirty = Array.from(this.documents.values()).filter(needsSave);
		if (!dirty.length) {
			return false;
		}
		const choice = await this.dialogs.showSaveConfirm(dirty.map(document => document.name));
		if (choice === ConfirmResult.DONT_SAVE) {
			this.discardOnShutdown = dirty;
			return false;
		}
		if (choice !== ConfirmResult.SAVE) {
			return true;
		}
		try {
			for (const document of dirty) {
				if (document.isDirty && !await this.save(document, false)) {
					return true;
				}
			}
			return Array.from(this.documents.values()).some(needsSave);
		} catch (error) {
			this.notifications.error(error);
			return true;
		}
	}

	get(queryId: string, label?: string, restoredFile?: URI): NyalaQueryDocument {
		if (this._store.isDisposed) {
			throw new CancellationError();
		}
		const existing = this.documents.get(queryId);
		if (existing) {
			return existing;
		}
		const document = new NyalaQueryDocument(queryId, this.createName(label), this.modelService, this.languageService, this.contextService, restoredFile);
		// The listener drops the registry entry — but only the one that still belongs to this
		// document: a listener of the disposal may already have opened the same query again, in
		// which case that new document's listener and entry must survive.
		const listener = new DisposableStore();
		listener.add(this.drafts.track(document));
		listener.add(document.onDidDispose(() => {
			if (this.documentListeners.get(queryId) === listener) {
				this.documentListeners.deleteAndDispose(queryId);
			}
			if (this.documents.get(queryId) === document) {
				this.documents.delete(queryId);
			}
		}));
		this.documentListeners.set(queryId, listener);
		this.documents.set(queryId, document);
		return document;
	}

	/** Only new, unnamed documents advance the window's counter. Split editors share the original name. */
	private createName(label: string | undefined): string {
		const used = new Set(Array.from(this.documents.values(), document => document.name));
		if (label) {
			let name = label;
			for (let index = 2; used.has(name); index++) {
				name = localize('nyala.query.duplicateName', '{0} ({1})', label, index);
			}
			return name;
		}

		let name: string;
		do {
			name = localize('nyala.query.name', 'Query {0}', this.nextQueryNumber++);
		} while (used.has(name));
		return name;
	}

	peek(queryId: string): NyalaQueryDocument | undefined {
		return this.documents.get(queryId);
	}

	private owner(resource: URI): NyalaQueryDocument | undefined {
		for (const document of this.documents.values()) {
			if (this.uriIdentity.extUri.isEqual(document.fileResource, resource)) {
				return document;
			}
		}
		return undefined;
	}

	/** Layout deserialization is synchronous. Reserve one unbound document per local SQL file. */
	restoreFile(resource: URI): NyalaQueryDocument {
		this.validateFile(resource);
		return this.owner(resource) ?? this.get(generateUuid(), basename(resource), resource);
	}

	openFile(resource: URI, restoring?: NyalaQueryDocument): Promise<NyalaQueryDocument> {
		return this.fileOperations.queue(async () => {
			this.validateFile(resource);
			const existing = this.owner(resource);
			if (restoring && restoring !== existing) {
				throw new CancellationError();
			}
			if (existing?.file) {
				return existing;
			}
			const { value, mtime, etag, encoding } = await this.files.read(resource, { acceptTextOnly: true });
			if (restoring?.isDisposed) {
				throw new CancellationError();
			}
			const document = this.owner(resource) ?? this.get(generateUuid(), basename(resource));
			document.setText(value, { resource, mtime, etag, encoding });
			return document;
		});
	}

	private validateFile(resource: URI): void {
		if (resource.scheme !== Schemas.file || extname(resource).toLowerCase() !== '.sql') {
			throw new Error(localize('nyala.query.sqlFile', 'Choose a local file with the .sql extension.'));
		}
	}

	/** Serialize file ownership changes so two queries cannot claim the same path concurrently. */
	save(document: NyalaQueryDocument, saveAs: boolean): Promise<boolean> {
		return this.fileOperations.queue(async () => {
			if (document.isDisposed || (document.fileResource && !document.file)) {
				return false;
			}
			const previous = document.file;
			let target = previous?.resource;
			if (saveAs || !target) {
				// A suggested name can come from an arbitrary database object, never a path.
				const name = /\.sql$/i.test(document.name) ? document.name : `${document.name}.sql`;
				const suggestion = isValidBasename(name, true) ? name : 'Query.sql';
				target = await this.dialogs.showSaveDialog({
					defaultUri: target ?? joinPath(await this.dialogs.defaultFilePath(Schemas.file), suggestion),
					filters: [{ name: localize('nyala.query.sqlFiles', 'SQL Files'), extensions: ['sql'] }],
					availableFileSystems: [Schemas.file],
				});
				if (!target || document.isDisposed) {
					return false;
				}
			}
			this.validateFile(target);
			const owner = this.owner(target);
			if ((owner && owner !== document) || this.files.isDirty(target)) {
				throw new Error(localize('nyala.query.fileOpen', '"{0}" is already open for editing. Choose a different file.', basename(target)));
			}
			const model = document.getModel();
			model.pushStackElement();
			const version = model.getAlternativeVersionId();
			const text = model.getValue();
			const sameFile = this.uriIdentity.extUri.isEqual(previous?.resource, target);
			const { mtime, etag } = await this.files.write(target, text, {
				encoding: previous?.encoding,
				mtime: sameFile ? previous?.mtime : undefined,
				etag: sameFile ? previous?.etag : undefined,
			});
			if (document.isDisposed) {
				return false;
			}
			document.markSaved({ resource: target, mtime, etag, encoding: previous?.encoding }, text, version);
			return true;
		});
	}

	/**
	 * How many disposal subscriptions the service currently holds. It must equal the number of live
	 * documents: a value that grows with the number of queries ever opened is a listener leak.
	 * Diagnostics for tests, not a UI contract.
	 */
	get documentListenerCount(): number {
		return this.documentListeners.size;
	}

	override dispose(): void {
		this.documentListeners.clearAndDisposeAll();
		for (const document of [...this.documents.values()]) {
			document.dispose();
		}
		this.documents.clear();
		super.dispose();
	}
}
