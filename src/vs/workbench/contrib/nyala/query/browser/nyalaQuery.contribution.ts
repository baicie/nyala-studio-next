/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Registration of the N-202 query editor: the pane, the serializer that restores a query tab
// after a window reload, the resolver that opens `nyala-query:` URIs in it, the context service
// and the two commands a user needs to reach the tab. Everything here uses the workbench's own
// registries; there is no second tab system and no replacement for `IEditorService`.
//
// The layout stores a local file URI or an untitled query id. Draft text is kept separately.

import { Disposable, DisposableMap, DisposableStore } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { SyncDescriptor } from '../../../../../platform/instantiation/common/descriptors.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../../browser/editor.js';
import { EditorExtensions, IEditorFactoryRegistry, IEditorSerializer } from '../../../../common/editor.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IEditorResolverService, RegisteredEditorPriority } from '../../../../services/editor/common/editorResolverService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../../common/contributions.js';
import { InstantiationType, registerSingleton } from '../../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService, ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { Action2, MenuId, MenuRegistry, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../../platform/contextkey/common/contextkey.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { ILanguageFeaturesService } from '../../../../../editor/common/services/languageFeatures.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
import { ITextModelService } from '../../../../../editor/common/services/resolverService.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IQuickInputService, IQuickPickItem } from '../../../../../platform/quickinput/common/quickInput.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { localize, localize2 } from '../../../../../nls.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { NYALA_CONNECTIONS_VIEW_ID } from '../../bootstrap/browser/nyalaConnectionsView.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { Schemas } from '../../../../../base/common/network.js';
import { connectionTargetDescription, INyalaConnectionService } from '../../connections/common/nyalaConnectionService.js';
import { NyalaQueryCompletionProvider } from '../common/nyalaQueryCompletion.js';
import { INyalaQueryContextService } from '../common/nyalaQueryContext.js';
import { NyalaQueryContextService } from '../common/nyalaQueryContextService.js';
import { INyalaQueryDocumentService, NyalaQueryDocumentService } from '../common/nyalaQueryDocumentService.js';
import { INyalaQueryExecutionService } from '../common/nyalaQueryExecutionService.js';
import { INyalaQueryHistoryService, NyalaQueryHistoryService } from '../common/nyalaQueryHistory.js';
import { NyalaQueryEditorInput } from '../common/nyalaQueryEditorInput.js';
import { NYALA_QUERY_LANGUAGE_ID, NYALA_QUERY_SCHEME, nyalaQueryResource, queryIdOf } from '../common/nyalaQueryResource.js';
import { NyalaQueryEditorPane } from './nyalaQueryEditorPane.js';
import { NyalaWorkspaceConnections } from './nyalaWorkspaceConnections.js';
// The execution commands register themselves; this import keeps them in the same contribution.
import './nyalaAssistant.contribution.js';
import './nyalaQueryDrafts.contribution.js';
import './nyalaQueryExecution.contribution.js';
import './nyalaQueryHistory.contribution.js';
import './nyalaQuerySmoke.contribution.js';
import './nyalaResults.contribution.js';

export const NYALA_NEW_QUERY_COMMAND_ID = 'nyala.query.new';
export const NYALA_CHANGE_CONNECTION_COMMAND_ID = 'nyala.query.changeConnection';

class NyalaHistoryRecorder extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.nyala.queryHistory';

	constructor(
		@INyalaQueryExecutionService executions: INyalaQueryExecutionService,
		@INyalaQueryHistoryService history: INyalaQueryHistoryService,
	) {
		super();
		this._register(executions.onDidChangeExecution(record => history.record(record)));
	}
}

registerSingleton(INyalaQueryHistoryService, NyalaQueryHistoryService, InstantiationType.Eager);
registerWorkbenchContribution2(NyalaHistoryRecorder.ID, NyalaHistoryRecorder, WorkbenchPhase.BlockRestore);
registerSingleton(INyalaQueryContextService, NyalaQueryContextService, InstantiationType.Delayed);
registerSingleton(INyalaQueryDocumentService, NyalaQueryDocumentService, InstantiationType.Delayed);
registerWorkbenchContribution2(NyalaWorkspaceConnections.ID, NyalaWorkspaceConnections, WorkbenchPhase.AfterRestored);

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(
		NyalaQueryEditorPane,
		NyalaQueryEditorPane.ID,
		localize('nyala.query.editorLabel', "SQL Query")
	),
	[new SyncDescriptor(NyalaQueryEditorInput)]
);

/** Restore tab placement without persisting SQL, credentials or the execution target. */
export class NyalaQueryEditorSerializer implements IEditorSerializer {

	canSerialize(editorInput: EditorInput): boolean {
		return editorInput instanceof NyalaQueryEditorInput;
	}

	serialize(editorInput: EditorInput): string | undefined {
		if (!(editorInput instanceof NyalaQueryEditorInput)) {
			return undefined;
		}
		const file = editorInput.document.fileResource;
		return JSON.stringify(file ? { file: file.toString() } : { queryId: editorInput.queryId });
	}

	deserialize(instantiationService: IInstantiationService, serializedEditor: string): EditorInput | undefined {
		try {
			const data = JSON.parse(serializedEditor) as { queryId?: unknown; file?: unknown };
			if (data.file !== undefined) {
				if (typeof data.file !== 'string' || !data.file.startsWith('file:///')) {
					return undefined;
				}
				const resource = URI.parse(data.file, true);
				if (resource.authority || resource.query || resource.fragment || resource.path.startsWith('//') || resource.path.includes('\\') || resource.path.includes('\0')) {
					return undefined;
				}
				const document = instantiationService.invokeFunction(accessor => accessor.get(INyalaQueryDocumentService).restoreFile(resource));
				return instantiationService.createInstance(NyalaQueryEditorInput, document.queryId, undefined);
			}
			const queryId = typeof data.queryId === 'string' ? data.queryId : undefined;
			if (!queryId || !/^[A-Za-z0-9_-]+$/.test(queryId)) {
				return undefined;
			}
			return instantiationService.createInstance(NyalaQueryEditorInput, queryId, undefined);
		} catch {
			return undefined;
		}
	}
}

Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory).registerEditorSerializer(
	NyalaQueryEditorInput.ID,
	NyalaQueryEditorSerializer
);

class NyalaQueryEditorResolverContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.nyalaQueryEditorResolver';

	constructor(
		@IEditorResolverService editorResolverService: IEditorResolverService,
		@ITextModelService textModelService: ITextModelService,
		@IModelService modelService: IModelService,
		@INyalaQueryDocumentService documents: INyalaQueryDocumentService,
		@INyalaConnectionService connections: INyalaConnectionService,
		@ILanguageFeaturesService languageFeatures: ILanguageFeaturesService,
		@ILogService logService: ILogService,
		@IInstantiationService private readonly instantiationService: IInstantiationService,
	) {
		super();
		// Word-based suggestions from other SQL buffers must not cross query bindings.
		this._register(languageFeatures.completionProvider.register(
			{ scheme: NYALA_QUERY_SCHEME, language: NYALA_QUERY_LANGUAGE_ID, exclusive: true },
			new NyalaQueryCompletionProvider(documents, connections)
		));
		// Monaco features such as word highlighting resolve the live buffer by URI.
		// Keep a reference while the query document owns the model, so releasing a
		// temporary editor reference cannot destroy unsaved SQL.
		this._register(textModelService.registerTextModelContentProvider(NYALA_QUERY_SCHEME, {
			provideTextContent: async resource => queryIdOf(resource) ? modelService.getModel(resource) : null,
		}));
		const models = this._register(new DisposableMap<ITextModel, DisposableStore>());
		this._register(modelService.onModelAdded(model => {
			if (!queryIdOf(model.uri)) {
				return;
			}
			const lifetime = new DisposableStore();
			models.set(model, lifetime);
			lifetime.add(model.onWillDispose(() => models.deleteAndDispose(model)));
			void textModelService.createModelReference(model.uri).then(reference => {
				if (lifetime.isDisposed) {
					reference.dispose();
				} else {
					lifetime.add(reference);
				}
			}, () => {
				if (!lifetime.isDisposed) {
					logService.warn('Nyala: failed to retain the query editor model.');
				}
			});
		}));
		// Keep Open With available. Only local SQL files use a Nyala query as their default editor.
		this._register(editorResolverService.registerEditor(
			'*.sql',
			{
				id: NyalaQueryEditorInput.ID,
				label: localize('nyala.query.editorLabel', "SQL Query"),
				priority: RegisteredEditorPriority.default,
			},
			{ canSupportResource: resource => resource.scheme === Schemas.file },
			{
				createEditorInput: async ({ resource, options }) => {
					const document = await documents.openFile(resource);
					return {
						editor: this.instantiationService.createInstance(NyalaQueryEditorInput, document.queryId, undefined),
						options: { ...options, pinned: true },
					};
				},
			}
		));
		// globMatchesResource matches scheme and path only. Validate the authority in queryIdOf.
		this._register(editorResolverService.registerEditor(
			`${NYALA_QUERY_SCHEME}:/*`,
			{
				id: NyalaQueryEditorInput.ID,
				label: localize('nyala.query.editorLabel', "SQL Query"),
				priority: RegisteredEditorPriority.exclusive,
			},
			{
				singlePerResource: false,
				canSupportResource: resource => queryIdOf(resource) !== undefined,
			},
			{
				createEditorInput: ({ resource, options, label }) => {
					const queryId = queryIdOf(resource);
					if (!queryId) {
						throw new Error('A Nyala query URI must carry a query id.');
					}
					return {
						editor: this.instantiationService.createInstance(NyalaQueryEditorInput, queryId, label),
						options,
					};
				},
			}
		));
	}
}

/** Opens a new, empty query tab. Takes no connection: binding is an explicit user action. */
registerAction2(class extends Action2 {

	constructor() {
		super({
			id: NYALA_NEW_QUERY_COMMAND_ID,
			icon: Codicon.newFile,
			menu: {
				id: MenuId.ViewTitle,
				when: ContextKeyExpr.equals('view', NYALA_CONNECTIONS_VIEW_ID),
				group: 'navigation',
				order: 2,
			},
			title: localize2('nyala.query.new', 'Nyala: New Query'),
			f1: true,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await accessor.get(IEditorService).openEditor({ resource: nyalaQueryResource(generateUuid()), options: { pinned: true } });
	}
});

/**
 * Binds the active query tab to a connection the user picks. Unlike opening a query from the
 * Connections tree, this changes an existing tab.
 */
registerAction2(class extends Action2 {

	constructor() {
		super({
			id: NYALA_CHANGE_CONNECTION_COMMAND_ID,
			title: localize2('nyala.query.changeConnection', 'Nyala: Change Query Connection'),
			f1: true,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const editorService = accessor.get(IEditorService);
		const connectionService = accessor.get(INyalaConnectionService);
		const contextService = accessor.get(INyalaQueryContextService);
		const quickInput = accessor.get(IQuickInputService);
		const notifications = accessor.get(INotificationService);
		const logService = accessor.get(ILogService);

		const input = editorService.activeEditor;
		if (!(input instanceof NyalaQueryEditorInput)) {
			notifications.info(localize('nyala.query.notActive', 'Open a Nyala query tab first.'));
			return;
		}

		const blocked = contextService.transactions.switchBlocked(input.getContext());
		if (blocked) {
			notifications.warn(blocked);
			return;
		}
		const profiles = connectionService.connections;
		if (profiles.length === 0) {
			notifications.info(localize('nyala.query.noProfiles', 'Add a database connection first.'));
			return;
		}

		type ProfilePick = IQuickPickItem & { readonly profileId: string };
		const picks: ProfilePick[] = profiles.map(state => ({
			label: state.profile.displayName,
			description: connectionTargetDescription(state.profile.target),
			profileId: state.profile.profileId,
		}));
		const picked = await quickInput.pick(picks, {
			title: localize('nyala.query.pick.title', 'Connect this query to'),
			placeHolder: localize('nyala.query.pick.placeholder', 'Choose a connection for the active query tab'),
		});
		if (!picked) {
			return;
		}

		const context = input.getContext();
		const result = await contextService.bind(context, picked.profileId);
		if (!result.ok) {
			logService.warn(`Nyala: binding ${input.queryId} failed: ${result.message}`);
			notifications.warn(result.message);
		}
	}
});

// Reachable from the palette and from the tab's title menu; the menu entry appears only while a
// Nyala query tab is active, so it cannot act on some other editor by accident.
MenuRegistry.appendMenuItem(MenuId.EditorTitle, {
	command: {
		id: NYALA_CHANGE_CONNECTION_COMMAND_ID,
		title: localize2('nyala.query.changeConnection.short', 'Change Connection'),
		icon: Codicon.database,
	},
	when: ContextKeyExpr.equals('resourceScheme', NYALA_QUERY_SCHEME),
	group: 'navigation',
	order: 10,
});

registerWorkbenchContribution2(NyalaQueryEditorResolverContribution.ID, NyalaQueryEditorResolverContribution, WorkbenchPhase.BlockStartup);
