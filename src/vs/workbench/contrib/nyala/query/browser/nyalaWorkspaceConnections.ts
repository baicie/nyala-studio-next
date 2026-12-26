/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Event } from '../../../../../base/common/event.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IWorkbenchContribution } from '../../../../common/contributions.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { INyalaConnectionService } from '../../connections/common/nyalaConnectionService.js';
import { INyalaQueryContextService, NyalaQueryContext } from '../common/nyalaQueryContext.js';
import { INyalaQueryDocumentService } from '../common/nyalaQueryDocumentService.js';
import { nyalaQueryResource } from '../common/nyalaQueryResource.js';
import { NyalaQueryEditorInput } from '../common/nyalaQueryEditorInput.js';

const storageKey = 'nyala.connections.restore.v1';

interface IWorkspaceConnections {
	readonly profiles: string[];
	readonly bindings: Record<string, string>;
}

/** Reopen a workspace's live SQLite profiles once. Tab history and opening a file
 * later must never initiate a connection or recover a previous execution target. */
export class NyalaWorkspaceConnections extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'nyala.workspaceConnections';

	constructor(
		@INyalaQueryDocumentService documents: INyalaQueryDocumentService,
		@IEditorService private readonly editors: IEditorService,
		@INyalaConnectionService private readonly connections: INyalaConnectionService,
		@INyalaQueryContextService private readonly queries: INyalaQueryContextService,
		@IStorageService private readonly storage: IStorageService,
		@ILogService private readonly log: ILogService,
	) {
		super();
		// Only tabs restored by the layout are eligible. Files opened later and
		// orphan drafts recovered after a crash must start without a target.
		const queriesAtStartup = this.openQueries();
		// Draft recovery intentionally skips bound tabs. Finish it before assigning
		// execution targets, including when the database is faster than the disk.
		void documents.drafts.restore(async queryId => {
			if (!documents.peek(queryId)) {
				await editors.openEditor({
					resource: nyalaQueryResource(queryId),
					options: { pinned: true, inactive: !!editors.activeEditor, preserveFocus: true }
				});
			}
			return documents.peek(queryId);
		}).then(() => {
			if (!this._store.isDisposed) {
				this.restore(queriesAtStartup);
				// Remove the prior saved binding when BEGIN reserves its session, even
				// if the window never reaches its normal shutdown save.
				this._register(queries.transactions.onDidReserve(() => this.save()));
				this._register(storage.onWillSaveState(() => this.save()));
			}
		});
	}

	private openQueries(): Map<string, NyalaQueryContext> {
		const queries = new Map<string, NyalaQueryContext>();
		for (const editor of this.editors.editors) {
			if (editor instanceof NyalaQueryEditorInput && !editor.isDisposed()) {
				const resource = editor.document.fileResource ?? editor.resource;
				queries.set(resource.toString(), editor.getContext());
			}
		}
		return queries;
	}

	private save(): void {
		const profiles = new Set<string>();
		for (const row of this.connections.connections) {
			if (row.status === 'connected' && row.handle && this.queries.transactions.canRestore(row.handle)) {
				profiles.add(row.profile.profileId);
			}
		}
		if (!profiles.size) {
			this.storage.remove(storageKey, StorageScope.WORKSPACE);
			return;
		}
		const bindings: Record<string, string> = {};
		for (const [key, query] of this.openQueries()) {
			if (!query.transaction && !query.transactionIssue && query.profileId && profiles.has(query.profileId) && query.isBindingCurrent(this.connections.runtimeState)) {
				bindings[key] = query.profileId;
			}
		}
		this.storage.store(storageKey, { profiles: [...profiles], bindings }, StorageScope.WORKSPACE, StorageTarget.MACHINE);
	}

	private restore(queriesAtStartup: ReadonlyMap<string, NyalaQueryContext>): void {
		let saved: IWorkspaceConnections | undefined;
		try {
			saved = this.storage.getObject<IWorkspaceConnections>(storageKey, StorageScope.WORKSPACE);
		} catch {
			return;
		}
		if (!saved || !Array.isArray(saved.profiles)) {
			return;
		}

		// Look up existing profiles only. A stored tab can never supply a database path.
		const active = new Set(saved.profiles);
		const profiles = this.connections.connections.filter(row => row.status === 'disconnected' && active.has(row.profile.profileId));
		if (!profiles.length) {
			return;
		}
		const tabs = new Map<string, NyalaQueryContext[]>();
		for (const [key, query] of queriesAtStartup) {
			const id = saved.bindings?.[key];
			if (active.has(id)) {
				const group = tabs.get(id) ?? [];
				group.push(query);
				tabs.set(id, group);
			}
		}

		const reconnect = () => {
			const current = new Set(this.connections.connections);
			for (const row of profiles) {
				// A user action while waiting for the runtime replaces the original row.
				if (current.has(row)) {
					const id = row.profile.profileId;
					void this.reconnect(id, tabs.get(id) ?? []);
				}
			}
		};
		if (this.connections.runtimeState.status === 'ready') {
			reconnect();
			return;
		}

		// The side bar can be hidden on startup. Listen before reading the initial
		// runtime state, and never retry on later runtime restarts.
		const settled = Event.filter(this.connections.onDidChangeRuntime, state => state.status === 'ready' || state.status === 'failed' || state.status === 'stopped');
		this._register(Event.once(settled)(state => {
			if (state.status === 'ready') {
				reconnect();
			}
		}));
		void this.connections.refreshRuntime().catch(() => this.log.warn('Nyala: could not read runtime state for connection restore.'));
	}

	private async reconnect(profileId: string, tabs: readonly NyalaQueryContext[]): Promise<void> {
		try {
			await this.connections.connect(profileId);
			for (const tab of tabs) {
				if (!this._store.isDisposed && !tab.isDisposed) {
					await this.queries.bind(tab, profileId, 'restore');
				}
			}
		} catch {
			this.log.warn('Nyala: could not restore a workspace connection.');
		}
	}
}
