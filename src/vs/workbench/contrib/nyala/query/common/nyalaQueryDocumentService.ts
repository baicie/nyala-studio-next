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

import { RunOnceScheduler, Sequencer } from '../../../../../base/common/async.js';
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
import { ConfirmResult, IDialogService, IFileDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IEnvironmentService } from '../../../../../platform/environment/common/environment.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IUriIdentityService } from '../../../../../platform/uriIdentity/common/uriIdentity.js';
import { IWorkspaceContextService, WorkbenchState } from '../../../../../platform/workspace/common/workspace.js';
import { ILifecycleService, ShutdownReason } from '../../../../services/lifecycle/common/lifecycle.js';
import { ITextFileService } from '../../../../services/textfile/common/textfiles.js';
import { IWorkingCopyBackupService } from '../../../../services/workingCopy/common/workingCopyBackup.js';
import { INyalaQueryContextService } from './nyalaQueryContext.js';
import { NyalaQueryDocument } from './nyalaQueryDocument.js';
import { NYALA_RESTORE_DRAFTS, NyalaQueryDrafts } from './nyalaQueryDrafts.js';
import { holdsMutex } from './nyalaQueryExecution.js';
import { INyalaQueryExecutionService } from './nyalaQueryExecutionService.js';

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

	shouldConfirmClose(document: NyalaQueryDocument): boolean;
	confirmClose(documents: readonly NyalaQueryDocument[]): Promise<ConfirmResult>;
	restoreFile(resource: URI): NyalaQueryDocument;
	openFile(resource: URI, restoring?: NyalaQueryDocument): Promise<NyalaQueryDocument>;
	save(document: NyalaQueryDocument, saveAs: boolean): Promise<boolean>;
}

export class NyalaQueryDocumentService extends Disposable implements INyalaQueryDocumentService {

	declare readonly _serviceBrand: undefined;

	readonly drafts: NyalaQueryDrafts;
	private readonly documents = new Map<string, NyalaQueryDocument>();
	private readonly fileOperations = new Sequencer();
	private readonly confirmedRequests = new Set<string>();
	private readonly clearConfirmations = this._register(new RunOnceScheduler(() => this.confirmedRequests.clear(), 0));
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
		@INyalaQueryExecutionService private readonly executionService: INyalaQueryExecutionService,
		@IDialogService private readonly dialogService: IDialogService,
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
			id: 'nyala.query.transactions', label: localize('nyala.tx.shutdown', "Closing transactions")
		})));
		this._register(lifecycle.onBeforeShutdown(event => event.veto(this.confirmShutdown(event.reason), 'veto.nyalaQuery')));
		this._register(lifecycle.onShutdownVeto(() => this.discardOnShutdown = []));
		this._register(lifecycle.onWillShutdown(event => event.join(this.drafts.shutdown(this.discardOnShutdown), {
			id: 'nyala.query.drafts', label: localize('nyala.query.flushDrafts', 'Saving SQL drafts')
		})));
	}

	shouldConfirmClose(document: NyalaQueryDocument): boolean {
		if (document.isDisposed) {
			return false;
		}
		const record = this.executionService.getExecution(document.queryId);
		return this.ownsWrite(document) || document.isDirty || (!!record && holdsMutex(record) && !this.confirmedRequests.delete(record.requestId));
	}

	private ownsWrite(document: NyalaQueryDocument): boolean {
		const tx = document.context.transaction;
		return !!tx?.write && tx.ownerId === document.context.ownerId;
	}

	private checkWrites(documents: Iterable<NyalaQueryDocument>): boolean {
		for (const document of documents) {
			if (this.ownsWrite(document)) {
				this.notifications.warn(localize('nyala.write.finish', "Commit or roll back the write transaction in {0} before closing.", document.name));
				return false;
			}
		}
		return true;
	}

	/** Consent is local to this attempt. Only actual disposal stops a run, after all vetoes and saves. */
	private async confirmRunning(count: number, reason?: ShutdownReason): Promise<boolean> {
		if (!count) {
			return true;
		}
		const stop = reason === ShutdownReason.RELOAD ? localize('nyala.query.stopReload', "Stop and Reload")
			: reason === ShutdownReason.QUIT ? localize('nyala.query.stopQuit', "Stop and Quit")
				: reason === ShutdownReason.LOAD ? localize('nyala.query.stopSwitch', "Stop and Switch Workspace")
					: localize('nyala.query.stopClose', "Stop and Close");
		const { result } = await this.dialogService.prompt({
			type: 'warning',
			custom: true,
			message: count === 1 ? localize('nyala.query.oneRunning', "A SQL query is still running.")
				: localize('nyala.query.manyRunning', "{0} SQL queries are still running.", count),
			detail: localize('nyala.query.stopDetail', "Stopping discards unfinished results. Queries will not restart automatically."),
			buttons: [
				{ label: localize('nyala.query.keepRunning', "Keep Running"), run: () => false },
				{ label: stop, run: () => true },
			],
		});
		return result === true;
	}

	async confirmClose(documents: readonly NyalaQueryDocument[]): Promise<ConfirmResult> {
		const unique = [...new Set(documents)];
		if (!this.checkWrites(unique)) {
			return ConfirmResult.CANCEL;
		}
		const running = () => unique.flatMap(document => {
			const record = this.executionService.getExecution(document.queryId);
			return record && holdsMutex(record) ? [record.requestId] : [];
		});
		const initial = new Set(running());
		try {
			if (!await this.confirmRunning(initial.size)) {
				return ConfirmResult.CANCEL;
			}
			const dirty = unique.filter(document => document.isDirty);
			const choice = dirty.length ? await this.dialogs.showSaveConfirm(dirty.map(document => document.name)) : ConfirmResult.DONT_SAVE;
			if (choice === ConfirmResult.CANCEL) {
				return choice;
			}
			// Even an idle tab can start a query during the write. Save here so we can check again.
			if (choice === ConfirmResult.SAVE && (!await this.saveAll(dirty) || unique.some(document => document.isDirty))) {
				return ConfirmResult.CANCEL;
			}
			const current = running();
			if (!this.checkWrites(unique) || current.some(id => !initial.has(id))) {
				return ConfirmResult.CANCEL;
			}
			// Close All rechecks each group after handling the batch. Allow one immediate recheck
			// of the same request, never a later attempt, a new execution or a window shutdown.
			if (current.length) {
				for (const id of current) {
					this.confirmedRequests.add(id);
				}
				this.clearConfirmations.schedule();
			}
			// Any requested save has finished. The Workbench must not start another write.
			return ConfirmResult.DONT_SAVE;
		} catch (error) {
			// A throwing custom handler would fall back to the generic save dialog.
			this.notifications.error(error);
			return ConfirmResult.CANCEL;
		}
	}

	private async saveAll(documents: readonly NyalaQueryDocument[]): Promise<boolean> {
		for (const document of documents) {
			if (document.isDirty && !await this.save(document, false)) {
				return false;
			}
		}
		return true;
	}

	private async confirmShutdown(reason: ShutdownReason): Promise<boolean> {
		this.discardOnShutdown = [];
		if (!this.checkWrites(this.documents.values())) {
			return true;
		}
		if (this.contextService.transactions.controlPending) {
			this.notifications.warn(localize('nyala.tx.controlPending', "Wait for the transaction request to finish before closing this window."));
			return true;
		}
		await this.drafts.flush();
		const initial = new Set(this.executionService.executions.filter(holdsMutex));
		if (!await this.confirmRunning(initial.size, reason)) {
			return true;
		}
		// A queued request can acquire an execution ID while a dialog is open. Compare the records.
		const changed = () => !this.checkWrites(this.documents.values()) || this.contextService.transactions.controlPending || this.executionService.executions.some(record => holdsMutex(record) && !initial.has(record));
		const needsSave = (document: NyalaQueryDocument) => document.isDirty && !this.drafts.isBackedUp(document);
		const dirty = Array.from(this.documents.values()).filter(needsSave);
		if (!dirty.length) {
			return changed();
		}
		const choice = await this.dialogs.showSaveConfirm(dirty.map(document => document.name));
		if (choice === ConfirmResult.DONT_SAVE && !changed()) {
			this.discardOnShutdown = dirty;
			return false;
		}
		if (choice !== ConfirmResult.SAVE) {
			return true;
		}
		try {
			return !await this.saveAll(dirty) || changed() || Array.from(this.documents.values()).some(needsSave);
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
