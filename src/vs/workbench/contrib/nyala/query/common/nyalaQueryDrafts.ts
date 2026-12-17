/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler, Sequencer } from '../../../../../base/common/async.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../../../base/common/lifecycle.js';
import { joinPath } from '../../../../../base/common/resources.js';
import { URI } from '../../../../../base/common/uri.js';
import { localize } from '../../../../../nls.js';
import { FileOperationResult, FileSystemProviderCapabilities, IFileService, toFileOperationResult } from '../../../../../platform/files/common/files.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IWorkingCopyBackupService } from '../../../../services/workingCopy/common/workingCopyBackup.js';
import { NyalaQueryDocument } from './nyalaQueryDocument.js';

export const NYALA_RESTORE_DRAFTS = 'nyala.query.restoreDrafts';

// Without a folder, Workbench only retains the window's workspace id after a crash if it has
// a backup. The marker has no contents, query id, connection or path to the draft directory.
const windowMarker = { typeId: 'nyala.query.drafts', resource: URI.from({ scheme: 'nyala-drafts', path: '/window' }) };

interface IDraft {
	readonly schemaVersion: 1;
	readonly queryId: string;
	readonly documentVersion: number;
	readonly text: string;
}

interface ITrackedDraft {
	readonly scheduler: RunOnceScheduler;
	storedVersion?: number;
	hasFile: boolean;
}

function parseDraft(value: string, queryId: string): IDraft | undefined {
	const draft: Partial<IDraft> | null = JSON.parse(value);
	if (draft?.schemaVersion !== 1 || draft.queryId !== queryId || typeof draft.documentVersion !== 'number' ||
		!Number.isSafeInteger(draft.documentVersion) || draft.documentVersion < 1 || typeof draft.text !== 'string' || !draft.text) {
		return undefined;
	}
	return { schemaVersion: 1, queryId, documentVersion: draft.documentVersion, text: draft.text };
}

/** One owner per workspace. Serialize writes and deletions so a late write cannot undo a clear. */
export class NyalaQueryDrafts extends Disposable {
	private readonly tracked = new Map<NyalaQueryDocument, ITrackedDraft>();
	private readonly operations = new Sequencer();
	private enabled = false;
	private stopping = false;
	private generation = 0;

	constructor(
		private readonly directory: URI,
		private readonly files: IFileService,
		private readonly notifications: INotificationService,
		private readonly emptyWindowBackups?: IWorkingCopyBackupService,
	) {
		super();
	}

	async setEnabled(enabled: boolean): Promise<void> {
		if (enabled === this.enabled) {
			return;
		}
		this.enabled = enabled;
		if (!enabled) {
			return this.clear();
		}
		for (const [document, state] of this.tracked) {
			this.changed(document, state);
		}
	}

	track(document: NyalaQueryDocument): IDisposable {
		const listeners = new DisposableStore();
		const state: ITrackedDraft = {
			scheduler: listeners.add(new RunOnceScheduler(() => this.write(document, state), 750)),
			hasFile: false,
		};
		this.tracked.set(document, state);
		listeners.add(document.onDidChangeText(() => this.changed(document, state)));
		listeners.add(document.onDidDispose(() => {
			if (!this.stopping && !this._store.isDisposed) {
				this.retire(document, state);
			}
			listeners.dispose();
		}));
		listeners.add(toDisposable(() => this.tracked.delete(document)));
		return listeners;
	}

	private resource(queryId: string): URI {
		return joinPath(this.directory, `${queryId}.json`);
	}

	private changed(document: NyalaQueryDocument, state: ITrackedDraft): void {
		if (!this.enabled || this.stopping) {
			return;
		}
		if (document.fileResource || !document.hasText) {
			this.retire(document, state);
		} else {
			state.scheduler.schedule();
		}
	}

	private retire(document: NyalaQueryDocument, state: ITrackedDraft): void {
		state.scheduler.cancel();
		if (state.hasFile) {
			state.hasFile = false;
			state.storedVersion = undefined;
			void this.remove(this.resource(document.queryId)).catch(() => this.reportDeleteError());
		}
	}

	private write(document: NyalaQueryDocument, state: ITrackedDraft): void {
		const queryId = document.queryId;
		if (!/^[a-zA-Z0-9_-]{1,128}$/.test(queryId)) {
			return;
		}
		const model = document.getModel();
		const draft: IDraft = { schemaVersion: 1, queryId, documentVersion: model.getVersionId(), text: model.getValue() };
		const generation = this.generation;
		state.hasFile = true;
		void this.operations.queue(async () => {
			await this.emptyWindowBackups?.backup(windowMarker);
			const resource = this.resource(queryId);
			const atomic = this.files.hasCapability(resource, FileSystemProviderCapabilities.FileAtomicWrite);
			await this.files.writeFile(resource, VSBuffer.fromString(JSON.stringify(draft)), atomic ? { atomic: { postfix: '.tmp' } } : undefined);
			if (generation === this.generation && state.hasFile) {
				state.storedVersion = draft.documentVersion;
			}
		}).catch(() => {
			this.notifications.warn(localize('nyala.drafts.writeError', 'Nyala could not update a local SQL draft. Save the query to a file to keep your changes.'));
		});
	}

	isBackedUp(document: NyalaQueryDocument): boolean {
		const version = this.tracked.get(document)?.storedVersion;
		return this.enabled && version !== undefined && !document.fileResource && !document.isDisposed && document.getModel().getVersionId() === version;
	}

	async flush(): Promise<void> {
		for (const [document, state] of this.tracked) {
			if (state.scheduler.isScheduled()) {
				state.scheduler.cancel();
				this.write(document, state);
			}
		}
		await this.operations.queue(async () => undefined);
	}

	async shutdown(discard: readonly NyalaQueryDocument[] = []): Promise<void> {
		this.stopping = true;
		for (const document of discard) {
			const state = this.tracked.get(document);
			if (state) {
				this.retire(document, state);
			}
		}
		await this.flush();
		// The native backup tracker may have cleared empty-window markers during before-shutdown.
		if (this.enabled && this.emptyWindowBackups && this.hasDrafts()) {
			await this.emptyWindowBackups.backup(windowMarker);
		}
	}

	private hasDrafts(): boolean {
		return Array.from(this.tracked.values()).some(state => state.storedVersion !== undefined);
	}

	private remove(resource: URI): Promise<void> {
		return this.operations.queue(async () => {
			try {
				await this.files.del(resource, { recursive: true });
			} catch (error) {
				if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) {
					throw error;
				}
			}
			if (this.emptyWindowBackups && !this.hasDrafts()) {
				await this.emptyWindowBackups.discardBackup(windowMarker);
			}
		});
	}

	private reportDeleteError(): void {
		this.notifications.error(localize('nyala.drafts.deleteError', 'Nyala could not delete local SQL drafts. Check the disk permissions and try clearing drafts again.'));
	}

	async clear(): Promise<void> {
		this.generation++;
		for (const state of this.tracked.values()) {
			state.scheduler.cancel();
			state.storedVersion = undefined;
			state.hasFile = false;
		}
		await this.remove(this.directory);
	}

	/** A crash can leave a draft on disk before the window layout has recorded its editor. */
	async restore(open: (queryId: string) => Promise<NyalaQueryDocument | undefined>): Promise<void> {
		const generation = this.generation;
		const current = () => this.enabled && !this.stopping && !this._store.isDisposed && this.generation === generation;
		if (!current()) {
			return;
		}
		let entries;
		try {
			entries = (await this.files.resolve(this.directory)).children ?? [];
		} catch (error) {
			if (toFileOperationResult(error) !== FileOperationResult.FILE_NOT_FOUND) {
				this.notifications.warn(localize('nyala.drafts.readError', 'Nyala could not read local SQL drafts for this workspace.'));
			}
			return;
		}
		let failed = false;
		for (const entry of entries) {
			const id = /^([a-zA-Z0-9_-]{1,128})\.json$/.exec(entry.name)?.[1];
			if (!id || !entry.isFile || entry.isSymbolicLink || !current()) {
				continue;
			}
			try {
				const draft = parseDraft((await this.files.readFile(entry.resource)).value.toString(), id);
				if (!draft || !current()) {
					failed = true;
					continue;
				}
				const document = await open(id);
				if (!current() || !document || document.queryId !== id || document.isDisposed || document.fileResource || document.hasText || document.isDirty ||
					document.context.isBound || document.context.bindingState === 'switching') {
					continue;
				}
				const state = this.tracked.get(document);
				if (state) {
					const model = document.getModel();
					model.setValue(draft.text);
					state.scheduler.cancel();
					state.hasFile = true;
					state.storedVersion = model.getVersionId();
				}
			} catch {
				failed = true;
			}
		}
		if (failed && current()) {
			this.notifications.warn(localize('nyala.drafts.restoreError', 'Some local SQL drafts could not be restored. Their files were left in place.'));
		}
	}
}
