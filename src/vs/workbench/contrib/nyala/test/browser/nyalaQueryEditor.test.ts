/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// N-202 acceptance tests for the query editor itself: the EditorInput's identity and URI, the
// text model per query, the pane's status line, and the guarantees a tab must keep while it is
// open, closed and reopened. Everything here runs against real workbench services except the
// runtime, which a fake connection service stands in for.

import assert from 'assert';
import { Dimension } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../../base/common/errors.js';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { DisposableStore, toDisposable } from '../../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ILanguageService } from '../../../../../editor/common/languages/language.js';
import { IModelService } from '../../../../../editor/common/services/model.js';
import { IEnvironmentService } from '../../../../../platform/environment/common/environment.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { createInMemoryFileService } from '../../../../../platform/files/test/common/inMemoryFileService.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { INyalaRuntimeState } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { ITestInstantiationService, TestBeforeShutdownEvent, TestLifecycleService, workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { IWorkingCopyBackupService } from '../../../../services/workingCopy/common/workingCopyBackup.js';
import { NYALA_CHANGE_CONNECTION_COMMAND_ID, NYALA_NEW_QUERY_COMMAND_ID, NyalaQueryEditorSerializer } from '../../query/browser/nyalaQuery.contribution.js';
import { NyalaQueryEditorPane } from '../../query/browser/nyalaQueryEditorPane.js';
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { NyalaQueryContextService } from '../../query/common/nyalaQueryContextService.js';
import { NyalaQueryEditorInput } from '../../query/common/nyalaQueryEditorInput.js';
import { INyalaQueryDocumentService, NyalaQueryDocumentService } from '../../query/common/nyalaQueryDocumentService.js';
import { INyalaQueryExecutionService } from '../../query/common/nyalaQueryExecutionService.js';
import { NyalaQueryDrafts } from '../../query/common/nyalaQueryDrafts.js';
import { NYALA_QUERY_SCHEME, nyalaQueryResource, queryIdOf } from '../../query/common/nyalaQueryResource.js';
import { INyalaCatalog, INyalaConnectionHandle, INyalaConnectionService, INyalaConnectionState, INyalaRuntimeBridge } from '../../connections/common/nyalaConnectionService.js';
import { IEditorGroup } from '../../../../services/editor/common/editorGroupsService.js';
import { InMemoryStorageService, IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { NyalaWorkspaceConnections } from '../../query/browser/nyalaWorkspaceConnections.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { EditorExtensions, EditorInputCapabilities, EditorResourceAccessor, IEditorFactoryRegistry } from '../../../../common/editor.js';
import { ConfirmResult, IFileDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { ITextFileService } from '../../../../services/textfile/common/textfiles.js';
import { createFileStat } from '../../../../test/common/workbenchTestServices.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { MenuId, MenuRegistry, isIMenuItem } from '../../../../../platform/actions/common/actions.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IEditorPaneRegistry } from '../../../../browser/editor.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { TestCodeEditor } from '../../../../../editor/test/browser/testCodeEditor.js';
import { IEditorOptions as ICodeEditorOptions } from '../../../../../editor/common/config/editorOptions.js';

/**
 * The pane with the test editor control. `workbenchInstantiationService` has no
 * `IUserInteractionService`, which a real `CodeEditorWidget` needs for its focus tracker; every
 * workbench editor suite substitutes `TestCodeEditor` for exactly this reason.
 */
class TestNyalaQueryEditorPane extends NyalaQueryEditorPane {
	protected override createEditorControl(parent: HTMLElement, configuration: ICodeEditorOptions): void {
		this.editorControl = this._register(this.instantiationService.createInstance(TestCodeEditor, parent, configuration, { contributions: [] }));
	}
}

/** A connection service whose rows the test controls. */
class FakeConnectionService implements INyalaConnectionService {

	declare readonly _serviceBrand: undefined;

	readonly changes = new Emitter<void>();
	readonly onDidChangeConnections = this.changes.event;
	readonly runtimeChanges = new Emitter<INyalaRuntimeState>();
	readonly onDidChangeRuntime = this.runtimeChanges.event;

	rows: INyalaConnectionState[] = [];
	runtimeState: INyalaRuntimeState = { generation: 1, status: 'ready' };
	readonly calls: string[] = [];
	private opens = 0;

	get connections(): readonly INyalaConnectionState[] {
		return this.rows;
	}

	async addProfile(): Promise<string> {
		throw new Error('profiles are seeded by the test');
	}

	async restoreProfiles(): Promise<void> { }

	async refreshRuntime(): Promise<INyalaRuntimeState> {
		return this.runtimeState;
	}

	async connect(profileId: string): Promise<void> {
		this.calls.push(`connect:${profileId}`);
		const row = this.rows.find(state => state.profile.profileId === profileId);
		if (row) {
			this.opens++;
			this.setRow({ ...row, status: 'connected', handle: { profileId, sessionId: `s_${this.opens}`, sessionGeneration: 1, runtimeGeneration: this.runtimeState.generation } });
		}
	}

	async disconnect(profileId: string): Promise<void> {
		this.calls.push(`disconnect:${profileId}`);
		const row = this.rows.find(state => state.profile.profileId === profileId);
		if (row) {
			this.setRow({ ...row, status: 'disconnected', handle: undefined });
		}
	}

	async refresh(): Promise<void> { }

	catalog(): INyalaCatalog | undefined {
		return undefined;
	}

	async listObjects(): Promise<never> {
		throw new Error('not used');
	}

	async describe(): Promise<never> {
		throw new Error('not used');
	}

	setRow(row: INyalaConnectionState): void {
		this.rows = this.rows.map(state => state.profile.profileId === row.profile.profileId ? row : state);
		this.changes.fire();
	}

	setRuntime(state: INyalaRuntimeState): void {
		this.runtimeState = state;
		this.runtimeChanges.fire(state);
	}

	dispose(): void {
		this.changes.dispose();
		this.runtimeChanges.dispose();
	}
}

function connectedRow(profileId: string, sessionId: string, path = `/tmp/${profileId}.sqlite`): INyalaConnectionState {
	const handle: INyalaConnectionHandle = { profileId, sessionId, sessionGeneration: 1, runtimeGeneration: 1 };
	return { profile: { profileId, displayName: `${profileId}.sqlite`, target: { driver: 'sqlite', path, readOnly: true } }, status: 'connected', handle };
}

suite('Nyala query editor', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let connections: FakeConnectionService;
	let contextService: NyalaQueryContextService;
	let documentService: NyalaQueryDocumentService;
	let instantiationService: ITestInstantiationService;
	let dialogs: IFileDialogService;
	let files: ITextFileService;

	setup(() => {
		connections = store.add(new FakeConnectionService());
		contextService = store.add(new NyalaQueryContextService(connections, new NullLogService(), new class extends mock<INyalaRuntimeBridge>() { }()));
		instantiationService = workbenchInstantiationService(undefined, store);
		instantiationService.stub(INyalaConnectionService, connections);
		instantiationService.stub(INyalaQueryContextService, contextService);
		instantiationService.stub(INyalaQueryExecutionService, new class extends mock<INyalaQueryExecutionService>() {
			override get executions() { return []; }
			override getExecution() { return undefined; }
		}());
		dialogs = instantiationService.invokeFunction(accessor => accessor.get(IFileDialogService));
		files = instantiationService.invokeFunction(accessor => accessor.get(ITextFileService));
		// The built-in `sql` language comes from an extension, which this suite does not load;
		// registering the id keeps the model's language the one the editor asks for.
		const languageService = instantiationService.invokeFunction(accessor => accessor.get(ILanguageService));
		store.add(languageService.registerLanguage({ id: 'sql' }));
		documentService = store.add(instantiationService.createInstance(NyalaQueryDocumentService));
		instantiationService.stub(INyalaQueryDocumentService, documentService);
	});

	function getModelService(): IModelService {
		return instantiationService.invokeFunction(accessor => accessor.get(IModelService));
	}

	function createInput(queryId = 'q_1', label?: string): NyalaQueryEditorInput {
		return store.add(instantiationService.createInstance(NyalaQueryEditorInput, queryId, label));
	}

	function createPane(): { pane: TestNyalaQueryEditorPane; container: HTMLElement } {
		const group = new class extends mock<IEditorGroup>() {
			override windowId = mainWindow.vscodeWindowId;
			override isPinned() { return false; }
			override isSticky() { return false; }
			override ariaLabel = 'Editor group';
		}();
		const pane = store.add(instantiationService.createInstance(TestNyalaQueryEditorPane, group));
		const container = document.createElement('div');
		mainWindow.document.body.appendChild(container);
		store.add(toDisposable(() => container.remove()));
		pane.create(container);
		pane.layout(new Dimension(800, 600));
		return { pane, container };
	}

	//#region Identity and URI

	test('table tabs use the object name without exposing it in the resource or layout', () => {
		const first = createInput('q_a', '客户');
		const split = createInput('q_a');
		const second = createInput('q_b', '客户');
		assert.deepStrictEqual([first.getName(), split.getName(), second.getName()], ['客户', '客户', '客户 (2)']);
		assert.strictEqual(createInput('q_c').getName(), 'Query 1');
		assert.strictEqual(first.resource.toString(), nyalaQueryResource('q_a').toString());
		assert.deepStrictEqual(JSON.parse(new NyalaQueryEditorSerializer().serialize(first)!), { queryId: 'q_a' });
	});

	test('generated names avoid open table names and suffixes', () => {
		createInput('q_a', 'Query 1');
		assert.strictEqual(createInput('q_b').getName(), 'Query 2');
		createInput('q_c', 'orders (2)');
		createInput('q_d', 'orders');
		assert.strictEqual(createInput('q_e', 'orders').getName(), 'orders (3)');
	});

	test('query numbers belong to the shared document and stay stable when a tab closes', () => {
		const first = createInput('q_a');
		const second = createInput('q_b');
		const split = createInput('q_b');
		assert.deepStrictEqual([first.getName(), second.getName(), split.getName()], ['Query 1', 'Query 2', 'Query 2']);
		first.dispose();
		second.getModel().setValue('SELECT 1;');
		assert.deepStrictEqual([second.getName(), createInput('q_c').getName()], ['Query 2', 'Query 3']);
	});

	test('the query URI carries the query id and no path, user, password or token', () => {
		connections.rows = [connectedRow('p_secret', 's_1', '/home/alice/secret/db.sqlite')];
		const input = createInput('q_9f3c');
		const context = contextService.create(input.queryId);

		assert.deepStrictEqual({
			uri: input.resource.toString(),
			scheme: input.resource.scheme,
			authority: input.resource.authority,
			path: input.resource.path,
			query: input.resource.query,
			fragment: input.resource.fragment,
			queryId: queryIdOf(input.resource),
			resourceIsInputs: input.resource === (input as unknown as { resource: unknown }).resource,
			contextIsSeparate: context.queryId === input.queryId,
		}, {
			uri: 'nyala-query://local/q_9f3c',
			scheme: NYALA_QUERY_SCHEME,
			authority: 'local',
			path: '/q_9f3c',
			query: '',
			fragment: '',
			queryId: 'q_9f3c',
			resourceIsInputs: true,
			contextIsSeparate: true,
		});
		assert.ok(!input.resource.toString().includes('alice'));
		assert.ok(!input.resource.toString().includes('sqlite'));
	});

	test('a resource with another scheme or no id is not a query', () => {
		assert.deepStrictEqual({
			otherScheme: queryIdOf(nyalaQueryResource('q_1').with({ scheme: 'file' })),
			otherAuthority: queryIdOf(nyalaQueryResource('q_1').with({ authority: 'remote' })),
			empty: queryIdOf(nyalaQueryResource('')),
			nested: queryIdOf(nyalaQueryResource('a/b')),
			none: queryIdOf(undefined),
		}, { otherScheme: undefined, otherAuthority: undefined, empty: undefined, nested: undefined, none: undefined });
	});

	test('two inputs for the same query id are the same tab; different ids are different tabs', () => {
		const a = createInput('q_1');
		const aAgain = createInput('q_1');
		const b = createInput('q_2');

		assert.deepStrictEqual({
			sameIdMatches: a.matches(aAgain),
			differentIdMatches: a.matches(b),
			untypedMatches: a.matches({ resource: nyalaQueryResource('q_1') }),
			untypedOther: a.matches({ resource: nyalaQueryResource('q_2') }),
		}, { sameIdMatches: true, differentIdMatches: false, untypedMatches: true, untypedOther: false });
	});

	//#endregion

	//#region Text models

	test('each query gets its own model, and the same query reuses its model', () => {
		const a = createInput('q_1');
		const b = createInput('q_2');
		const modelService = instantiationService.invokeFunction(accessor => accessor.get(IModelService));

		const modelA = a.getModel();
		modelA.setValue('SELECT 1;');

		assert.deepStrictEqual({
			distinct: modelA !== b.getModel(),
			uris: [modelA.uri.toString(), b.getModel().uri.toString()],
			reused: a.getModel() === modelA,
			fromService: modelService.getModel(a.resource) === modelA,
			language: modelA.getLanguageId(),
			text: modelA.getValue(),
		}, {
			distinct: true,
			uris: ['nyala-query://local/q_1', 'nyala-query://local/q_2'],
			reused: true,
			fromService: true,
			language: 'sql',
			text: 'SELECT 1;',
		});
	});

	test('closing the last tab of a query disposes its model, so reopening it starts empty', () => {
		const input = createInput('q_1');
		const model = input.getModel();
		model.setValue('SELECT * FROM customers;');
		input.dispose();

		const reopened = createInput('q_1');

		// The last holder destroyed the model, so the reopened tab starts clean; what must never
		// happen is inheriting another query's text.
		assert.notStrictEqual(reopened.getModel(), model);
		assert.strictEqual(model.isDisposed(), true);
		assert.strictEqual(reopened.getModel().getValue(), '');
		assert.strictEqual(reopened.getModel().uri.toString(), nyalaQueryResource('q_1').toString());
	});

	test('a tab is dirty only after its text diverges from the last saved state', () => {
		const input = createInput('q_1');
		const model = input.getModel();
		const dirtyStates: boolean[] = [input.isDirty()];

		model.setValue('SELECT 1;');
		dirtyStates.push(input.isDirty());
		input.markSaved();
		dirtyStates.push(input.isDirty());
		model.setValue('SELECT 2;');
		dirtyStates.push(input.isDirty());

		assert.deepStrictEqual(dirtyStates, [false, true, false, true]);
	});

	//#endregion

	//#region Model and context ownership

	test('two inputs for the same query share one model and one context', () => {
		const first = createInput('q_shared');
		const second = createInput('q_shared');
		const firstDirty: boolean[] = [];
		const secondDirty: boolean[] = [];
		const listeners = store.add(new DisposableStore());
		listeners.add(first.onDidChangeDirty(() => firstDirty.push(first.isDirty())));
		listeners.add(second.onDidChangeDirty(() => secondDirty.push(second.isDirty())));

		const model = first.getModel();
		model.setValue('SELECT 1;');

		assert.deepStrictEqual({
			sameDocument: first.document === second.document,
			sameModel: first.getModel() === second.getModel(),
			sameContext: first.getContext() === second.getContext(),
			sharedText: second.getModel().getValue(),
			bothDirty: [first.isDirty(), second.isDirty()],
			firstDirty,
			secondDirty,
			references: second.document.referenceCount,
		}, {
			sameDocument: true,
			sameModel: true,
			sameContext: true,
			sharedText: 'SELECT 1;',
			bothDirty: [true, true],
			firstDirty: [true],
			secondDirty: [true],
			references: 2,
		});
	});

	test('a label change in one input reaches the workbench for every input of the query', async () => {
		connections.rows = [connectedRow('p_a', 's_a')];
		const first = createInput('q_label');
		const second = createInput('q_label');
		const firstLabels: string[] = [];
		const secondLabels: string[] = [];
		const listeners = store.add(new DisposableStore());
		listeners.add(first.onDidChangeLabel(() => firstLabels.push(String(first.getDescription()))));
		listeners.add(second.onDidChangeLabel(() => secondLabels.push(String(second.getDescription()))));

		await contextService.bind(first.getContext(), 'p_a');

		assert.deepStrictEqual({
			firstLabels,
			secondLabels,
			firstDescriptions: [first.getDescription(), second.getDescription()],
		}, {
			firstLabels: ['p_a.sqlite'],
			secondLabels: ['p_a.sqlite'],
			firstDescriptions: ['p_a.sqlite', 'p_a.sqlite'],
		}, 'both inputs of one query repaint when its shared binding changes');

		firstLabels.length = 0;
		secondLabels.length = 0;
		connections.setRow({ ...connectedRow('p_a', 's_a'), status: 'disconnected', handle: undefined });

		assert.deepStrictEqual({
			firstLabels,
			secondLabels,
			descriptions: [first.getDescription(), second.getDescription()],
		}, {
			firstLabels: ['no connection'],
			secondLabels: ['no connection'],
			descriptions: ['no connection', 'no connection'],
		}, 'a disconnect repaints both tabs, not only the active one');
	});

	test('a switch leaves every input of the query without an execution target until it settles', async () => {
		connections.rows = [connectedRow('p_a', 's_a'), { ...connectedRow('p_b', 's_b'), status: 'disconnected', handle: undefined }];
		const first = createInput('q_switch');
		const second = createInput('q_switch');
		await contextService.bind(first.getContext(), 'p_a');
		const paneA = createPane().pane;
		const paneB = createPane().pane;
		await paneA.setInput(first, undefined, {}, CancellationToken.None);
		await paneB.setInput(second, undefined, {}, CancellationToken.None);

		const start = connections.connect.bind(connections);
		const gate = new DeferredPromise<void>();
		connections.connect = async (profileId: string) => {
			await gate.p;
			return start(profileId);
		};
		const switching = contextService.bind(second.getContext(), 'p_b');
		// The switch already handled everything up to its first real wait; a microtask flush is
		// enough to observe the pending state deterministically.
		await Promise.resolve();
		await Promise.resolve();

		const during = {
			state: first.getContext().bindingState,
			descriptions: [first.getDescription(), second.getDescription()],
			bindings: [paneA.getExecutionBinding(), paneB.getExecutionBinding()],
		};

		gate.complete();
		await switching;

		assert.deepStrictEqual({
			during,
			after: { profile: first.getContext().profileId, bindingA: paneA.getExecutionBinding()?.profileId, bindingB: paneB.getExecutionBinding()?.profileId },
		}, {
			during: { state: 'switching', descriptions: ['connecting to p_b.sqlite…', 'connecting to p_b.sqlite…'], bindings: [undefined, undefined] },
			after: { profile: 'p_b', bindingA: 'p_b', bindingB: 'p_b' },
		});
	});

	test('closing one of two tabs keeps the other tab\'s model and context alive', () => {
		const first = createInput('q_shared');
		const second = createInput('q_shared');
		first.getModel().setValue('SELECT 1;');
		const model = second.getModel();
		const context = second.getContext();

		first.dispose();

		const afterFirstClose = {
			modelAlive: !model.isDisposed(),
			modelStillRegistered: getModelService().getModel(model.uri) === model,
			text: second.getModel().getValue(),
			contextAlive: !context.isDisposed,
			contextStillRegistered: contextService.get('q_shared') === context,
			documentRegistered: documentService.peek('q_shared') === second.document,
			references: second.document.referenceCount,
		};

		second.getModel().setValue('SELECT 2;');

		assert.deepStrictEqual({
			afterFirstClose,
			editedAfterClose: second.getModel().getValue(),
			dirty: second.isDirty(),
		}, {
			afterFirstClose: {
				modelAlive: true,
				modelStillRegistered: true,
				text: 'SELECT 1;',
				contextAlive: true,
				contextStillRegistered: true,
				documentRegistered: true,
				references: 1,
			},
			editedAfterClose: 'SELECT 2;',
			dirty: true,
		});
	});

	test('two query ids never share a model or a context', () => {
		const a = createInput('q_a');
		const b = createInput('q_b');
		const modelA = a.getModel();
		const modelB = b.getModel();
		const contextA = a.getContext();
		const contextB = b.getContext();
		modelA.setValue('SELECT 1;');

		a.dispose();

		assert.deepStrictEqual({
			distinctModels: modelA !== modelB,
			distinctContexts: contextA !== contextB,
			distinctDocuments: a.document !== b.document,
			aModelGone: modelA.isDisposed(),
			bTextUntouched: b.getModel().getValue(),
			bModelAlive: !modelB.isDisposed(),
			bContextAlive: !contextB.isDisposed,
		}, {
			distinctModels: true,
			distinctContexts: true,
			distinctDocuments: true,
			aModelGone: true,
			bTextUntouched: '',
			bModelAlive: true,
			bContextAlive: true,
		});
	});

	test('closing and reopening many queries does not accumulate registry entries or listeners', () => {
		const rounds = 10;
		for (let index = 0; index < rounds; index++) {
			const input = createInput(`q_cycle_${index}`);
			input.getModel().setValue(`SELECT ${index};`);
			input.dispose();
		}

		// Two live documents at the end: the listener count must follow the live documents, not the
		// number of queries ever opened (rounds * 1 + the two below would mean a leak).
		const live = [createInput('q_live_a'), createInput('q_live_b')];

		assert.deepStrictEqual({
			listeners: documentService.documentListenerCount,
			liveDocuments: [documentService.peek('q_live_a') !== undefined, documentService.peek('q_live_b') !== undefined],
			closedGone: documentService.peek('q_cycle_3'),
			liveCount: live.length,
		}, {
			listeners: 2,
			liveDocuments: [true, true],
			closedGone: undefined,
			liveCount: 2,
		});

		for (const input of live) {
			input.dispose();
		}
		assert.strictEqual(documentService.documentListenerCount, 0, 'the last release removes the listener too');
	});

	test('a disposed document removes only its own listener, not a re-created one for the same id', () => {
		const first = createInput('q_reopen');
		const document = first.document;
		first.dispose();
		// Reopening the same id creates a new document and a new listener while the old one is gone.
		const second = createInput('q_reopen');

		assert.deepStrictEqual({
			newDocument: second.document !== document,
			listeners: documentService.documentListenerCount,
			registryIsNew: documentService.peek('q_reopen') === second.document,
		}, { newDocument: true, listeners: 1, registryIsNew: true });

		second.dispose();
		assert.strictEqual(documentService.documentListenerCount, 0);
		assert.strictEqual(documentService.peek('q_reopen'), undefined);
	});

	test('the last holder releases the document, and releasing twice is a no-op', () => {
		const first = createInput('q_last');
		const second = createInput('q_last');
		const document = first.document;
		const model = first.getModel();
		const context = first.getContext();
		model.setValue('SELECT 1;');

		first.dispose();
		const afterOneClose = {
			documentDisposed: document.isDisposed,
			references: document.referenceCount,
			modelAlive: !model.isDisposed(),
		};

		second.dispose();
		// Neither a repeated input dispose nor a repeated release may touch the other holder.
		first.dispose();
		second.dispose();

		assert.deepStrictEqual({
			afterOneClose,
			documentDisposed: document.isDisposed,
			references: document.referenceCount,
			modelDisposed: model.isDisposed(),
			modelGone: getModelService().getModel(model.uri),
			contextGone: contextService.get('q_last'),
			contextDisposed: context.isDisposed,
			registryEmpty: documentService.peek('q_last'),
		}, {
			afterOneClose: { documentDisposed: false, references: 1, modelAlive: true },
			documentDisposed: true,
			references: 0,
			modelDisposed: true,
			modelGone: null,
			contextGone: undefined,
			contextDisposed: true,
			registryEmpty: undefined,
		});

		// A closed document refuses to hand out its model instead of resurrecting it.
		assert.throws(() => document.getModel(), /was closed/);
	});

	//#endregion

	//#region Pane

	test('the pane edits the tab\'s model and its status line follows the tab\'s own context', async () => {
		connections.rows = [connectedRow('p_a', 's_a'), connectedRow('p_b', 's_b')];
		const tabA = createInput('q_a');
		const tabB = createInput('q_b');
		const { pane, container } = createPane();

		await pane.setInput(tabA, undefined, {}, CancellationToken.None);
		const statusA = container.querySelector('.nyala-query-status-label')?.textContent;
		await contextService.bind(contextService.create('q_a'), 'p_a');
		const boundA = container.querySelector('.nyala-query-status-label')?.textContent;

		await pane.setInput(tabB, undefined, {}, CancellationToken.None);
		const statusB = container.querySelector('.nyala-query-status-label')?.textContent;
		await contextService.bind(contextService.create('q_b'), 'p_b');
		const boundB = container.querySelector('.nyala-query-status-label')?.textContent;

		assert.deepStrictEqual({
			editing: pane.getText() === tabB.getModel().getValue(),
			statusA,
			boundA,
			statusB,
			boundB,
			bindingOfA: pane.getContext()?.queryId,
		}, {
			editing: true,
			statusA: 'No connection',
			boundA: 'p_a.sqlite',
			statusB: 'No connection',
			boundB: 'p_b.sqlite',
			bindingOfA: 'q_b',
		});
	});

	test('the pane never executes an unbound tab, and follows a binding that is lost', async () => {
		connections.rows = [connectedRow('p_a', 's_a')];
		const input = createInput('q_1');
		const { pane, container } = createPane();
		await pane.setInput(input, undefined, {}, CancellationToken.None);
		const context = contextService.create('q_1');

		const before = pane.getExecutionBinding();
		await contextService.bind(context, 'p_a');
		const bound = pane.getExecutionBinding();
		connections.setRow({ ...connectedRow('p_a', 's_a'), status: 'lost', handle: undefined });
		const afterLoss = pane.getExecutionBinding();

		assert.deepStrictEqual({
			before: before,
			boundProfile: bound?.profileId,
			afterLoss: afterLoss,
			status: container.querySelector('.nyala-query-status-label')?.textContent,
		}, { before: undefined, boundProfile: 'p_a', afterLoss: undefined, status: 'No connection' });
	});

	test('a runtime restart makes an otherwise bound pane unable to execute', async () => {
		connections.rows = [connectedRow('p_a', 's_a')];
		const input = createInput('q_1');
		const { pane } = createPane();
		await pane.setInput(input, undefined, {}, CancellationToken.None);
		await contextService.bind(contextService.create('q_1'), 'p_a');
		const before = pane.getExecutionBinding();

		// The runtime state changes before the connection rows do; the pane must already refuse.
		connections.setRuntime({ generation: 2, status: 'ready' });
		const after = pane.getExecutionBinding();

		assert.deepStrictEqual({ before: before?.sessionId, after }, { before: 's_a', after: undefined });
	});

	test('switching the pane to another tab drops the previous tab\'s context listener', async () => {
		connections.rows = [connectedRow('p_a', 's_a'), connectedRow('p_b', 's_b')];
		const tabA = createInput('q_a');
		const tabB = createInput('q_b');
		const contextA = contextService.create('q_a');
		const contextB = contextService.create('q_b');
		const { pane, container } = createPane();

		await pane.setInput(tabA, undefined, {}, CancellationToken.None);
		await contextService.bind(contextA, 'p_a');
		await pane.setInput(tabB, undefined, {}, CancellationToken.None);
		await contextService.bind(contextB, 'p_b');
		// Tab A's binding changes while tab B is shown: the pane must keep showing tab B.
		await contextService.bind(contextA, 'p_b');

		assert.deepStrictEqual({
			context: pane.getContext(),
			binding: pane.getExecutionBinding()?.profileId,
			label: container.querySelector('.nyala-query-status-label')?.textContent,
		}, { context: contextB, binding: 'p_b', label: 'p_b.sqlite' });
	});

	test('two panes on two inputs of one query edit the same text and follow the same binding', async () => {
		connections.rows = [connectedRow('p_a', 's_a')];
		const first = createInput('q_pair');
		const second = createInput('q_pair');
		const paneA = createPane();
		const paneB = createPane();
		await paneA.pane.setInput(first, undefined, {}, CancellationToken.None);
		await paneB.pane.setInput(second, undefined, {}, CancellationToken.None);

		await contextService.bind(first.getContext(), 'p_a');
		const label = (container: HTMLElement) => container.querySelector('.nyala-query-status-label')?.textContent;

		first.getModel().setValue('SELECT * FROM customers;');

		const beforeClose = {
			textA: paneA.pane.getText(),
			textB: paneB.pane.getText(),
			sameContext: paneA.pane.getContext() === paneB.pane.getContext(),
			sameBinding: paneA.pane.getExecutionBinding() === paneB.pane.getExecutionBinding(),
			sessionA: paneA.pane.getExecutionBinding()?.sessionId,
			labelA: label(paneA.container),
			labelB: label(paneB.container),
		};

		// Close one of the two tabs: the other pane keeps editing the same, still-live model.
		paneA.pane.clearInput();
		first.dispose();
		second.getModel().setValue('SELECT 2;');

		assert.deepStrictEqual({
			beforeClose,
			afterClose: {
				textB: paneB.pane.getText(),
				modelAlive: !second.getModel().isDisposed(),
				labelB: label(paneB.container),
			},
		}, {
			beforeClose: {
				textA: 'SELECT * FROM customers;',
				textB: 'SELECT * FROM customers;',
				sameContext: true,
				sameBinding: true,
				sessionA: 's_a',
				labelA: 'p_a.sqlite',
				labelB: 'p_a.sqlite',
			},
			afterClose: {
				textB: 'SELECT 2;',
				modelAlive: true,
				labelB: 'p_a.sqlite',
			},
		});
	});

	//#endregion

	//#region Registration and commands

	test('the pane, resolver and serializer are registered for the query scheme exactly once', () => {
		const panes = Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane);
		const factories = Registry.as<IEditorFactoryRegistry>(EditorExtensions.EditorFactory);
		// The workbench calls this once at startup; serializers are instantiated then, not on
		// registration, so a test that asserts the serializer must do the same.
		factories.start({ get: id => instantiationService.invokeFunction(accessor => accessor.get(id)) });

		assert.deepStrictEqual({
			paneId: panes.getEditorPane(createInput('q_registered'))?.typeId,
			paneByQueryInput: panes.getEditorPane(createInput('q_other'))?.typeId,
			serializerFor: !!factories.getEditorSerializer(createInput('q_serialized')),
			newQueryCommand: !!CommandsRegistry.getCommand(NYALA_NEW_QUERY_COMMAND_ID),
			changeConnectionCommand: !!CommandsRegistry.getCommand(NYALA_CHANGE_CONNECTION_COMMAND_ID),
			titleMenu: MenuRegistry.getMenuItems(MenuId.EditorTitle).filter(item => isIMenuItem(item) && item.command.id === NYALA_CHANGE_CONNECTION_COMMAND_ID).length,
		}, {
			paneId: NyalaQueryEditorPane.ID,
			paneByQueryInput: NyalaQueryEditorPane.ID,
			serializerFor: true,
			newQueryCommand: true,
			changeConnectionCommand: true,
			titleMenu: 1,
		});
	});

	test('Nyala: New Query opens a query tab through the editor service', async () => {
		const opened: string[] = [];
		instantiationService.stub(IEditorService, new class extends mock<IEditorService>() {
			override readonly onDidActiveEditorChange = Event.None;
			override async openEditor(...args: unknown[]): Promise<undefined> {
				opened.push(EditorResourceAccessor.getOriginalUri(args[0] as EditorInput)?.toString() ?? '');
				return undefined;
			}
		}());
		const handler = CommandsRegistry.getCommand(NYALA_NEW_QUERY_COMMAND_ID)!.handler;

		await instantiationService.invokeFunction(accessor => handler(accessor));

		assert.strictEqual(opened.length, 1);
		assert.ok(/^nyala-query:\/\/local\/[0-9a-f-]{36}$/i.test(opened[0]), `a fresh query URI: ${opened[0]}`);
		assert.strictEqual(queryIdOf(URI.parse(opened[0])), opened[0].split('/').pop());
	});

	test('Change Query Connection refuses when the active tab is not a Nyala query', async () => {
		const messages: string[] = [];
		instantiationService.stub(IEditorService, new class extends mock<IEditorService>() {
			override readonly onDidActiveEditorChange = Event.None;
			override readonly activeEditor = undefined;
		}());
		instantiationService.stub(INotificationService, new class extends mock<INotificationService>() {
			override info(message: { toString(): string }) { messages.push(message.toString()); return { close: () => { }, onDidClose: Event.None, onDidChangeVisibility: Event.None, progress: undefined, updateMessage: () => { }, updateSeverity: () => { }, updateActions: () => { } }; }
		}());
		const handler = CommandsRegistry.getCommand(NYALA_CHANGE_CONNECTION_COMMAND_ID)!.handler;

		await instantiationService.invokeFunction(accessor => handler(accessor));

		assert.deepStrictEqual(messages, ['Open a Nyala query tab first.']);
	});

	//#endregion

	//#region Persistence and disposal

	const workspaceKey = 'nyala.connections.restore.v1';

	function offline(profileId: string): INyalaConnectionState {
		return { profile: connectedRow(profileId, '').profile, status: 'disconnected' };
	}

	async function startWorkspace(storage: IStorageService, editors: EditorInput[]) {
		instantiationService.stub(IStorageService, storage);
		instantiationService.stub(IEditorService, new class extends mock<IEditorService>() {
			override get editors(): EditorInput[] { return editors; }
		}());
		const workspace = store.add(instantiationService.createInstance(NyalaWorkspaceConnections));
		await timeout(0);
		return workspace;
	}

	test('a workspace reconnects each active database once, including one without tabs, with fresh sessions', async () => {
		const storage = store.add(new InMemoryStorageService());
		connections.rows = [connectedRow('p_a', 'old_session'), connectedRow('p_b', 'unused'), offline('p_off')];
		const first = createInput('q_first');
		const other = createInput('q_other');
		first.setText('SELECT private_text');
		await contextService.bind(first.getContext(), 'p_a');
		await contextService.bind(other.getContext(), 'p_a');
		const previous = await startWorkspace(storage, [first, other]);
		await storage.flush();
		const raw = storage.get(workspaceKey, StorageScope.WORKSPACE)!;
		assert.deepStrictEqual(JSON.parse(raw), {
			profiles: ['p_a', 'p_b'],
			bindings: { [first.resource.toString()]: 'p_a', [other.resource.toString()]: 'p_a' }
		});
		assert.strictEqual(storage.get(workspaceKey, StorageScope.PROFILE), undefined);
		previous.dispose();
		first.dispose();
		other.dispose();

		const restored = createInput('q_first');
		const second = createInput('q_other');
		connections.rows = [offline('p_a'), offline('p_b'), offline('p_off')];
		connections.runtimeState = { generation: 2, status: 'starting' };
		await startWorkspace(storage, [restored, second, createInput('q_first')]);
		assert.deepStrictEqual(connections.calls, []);
		connections.setRuntime({ generation: 2, status: 'ready' });
		await timeout(0);
		assert.deepStrictEqual(connections.calls, ['connect:p_a', 'connect:p_b']);
		assert.strictEqual(restored.getContext().sessionId, 's_1');
		assert.strictEqual(second.getContext().sessionId, 's_1');
		assert.strictEqual(second.getContext().runtimeGeneration, 2);
		await connections.disconnect('p_a');
		await connections.disconnect('p_b');
		await storage.flush();
		assert.strictEqual(storage.get(workspaceKey, StorageScope.WORKSPACE), undefined);
		connections.setRuntime({ generation: 3, status: 'ready' });
		assert.strictEqual(connections.calls.length, 4);
	});

	test('closed tabs, a missing profile and a failed reconnect cannot bind to another live database', async () => {
		const storage = store.add(new InMemoryStorageService());
		const inputs = ['missing', 'failed', 'ok'].map(id => createInput(id));
		storage.store(workspaceKey, {
			profiles: ['missing', 'failed', 'ok'],
			bindings: Object.fromEntries(inputs.map(input => [input.resource.toString(), input.queryId]))
		}, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		connections.rows = [offline('failed'), offline('ok')];
		const connect = connections.connect.bind(connections);
		connections.connect = async id => {
			if (id === 'failed') {
				connections.setRow({ ...offline(id), status: 'error', error: { message: 'file unavailable' } });
			} else {
				await connect(id);
			}
		};
		await startWorkspace(storage, inputs);
		assert.deepStrictEqual(inputs.map(tab => tab.getContext().profileId), [undefined, undefined, 'ok']);
		assert.deepStrictEqual(connections.calls, ['connect:ok']);
		inputs[2].dispose();
		assert.strictEqual(createInput('ok').getContext().profileId, undefined);
	});

	test('switching manually and closing tabs take precedence over a delayed reconnect', async () => {
		const storage = store.add(new InMemoryStorageService());
		const switched = createInput('switch');
		const closed = createInput('close');
		storage.store(workspaceKey, {
			profiles: ['p_a'],
			bindings: { [switched.resource.toString()]: 'p_a', [closed.resource.toString()]: 'p_a' }
		}, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		connections.rows = [offline('p_a'), offline('p_b')];
		const a = new DeferredPromise<void>();
		const b = new DeferredPromise<void>();
		const connect = connections.connect.bind(connections);
		connections.connect = async id => {
			await (id === 'p_a' ? a : b).p;
			await connect(id);
		};
		await startWorkspace(storage, [switched, closed]);
		const manual = contextService.bind(switched.getContext(), 'p_b');
		closed.dispose();
		const replacement = createInput('close');
		await a.complete();
		await timeout(0);
		assert.strictEqual(switched.getContext().profileId, undefined);
		assert.strictEqual(replacement.getContext().profileId, undefined);
		await b.complete();
		assert.ok((await manual).ok);
		assert.strictEqual(switched.getContext().profileId, 'p_b');
	});

	test('a pending startup reconnect cannot reopen a manually disconnected database or run after disposal', async () => {
		const storage = store.add(new InMemoryStorageService());
		storage.store(workspaceKey, { profiles: ['p_a'], bindings: {} }, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		connections.rows = [offline('p_a')];
		connections.runtimeState = { generation: 0, status: 'starting' };
		const workspace = await startWorkspace(storage, []);
		await connections.connect('p_a');
		await connections.disconnect('p_a');
		connections.setRuntime({ generation: 1, status: 'ready' });
		assert.deepStrictEqual(connections.calls, ['connect:p_a', 'disconnect:p_a']);
		workspace.dispose();
		connections.runtimeState = { generation: 1, status: 'starting' };
		const closed = await startWorkspace(storage, []);
		closed.dispose();
		connections.setRuntime({ generation: 2, status: 'ready' });
		assert.deepStrictEqual(connections.calls, ['connect:p_a', 'disconnect:p_a']);
	});

	test('the serializer stores the query id only, never the text, a session, path or credential', () => {
		connections.rows = [connectedRow('p_a', 's_a', '/home/alice/private.sqlite')];
		const input = createInput('q_1');
		input.getModel().setValue('SELECT * FROM customers WHERE token = \'sk-live-secret\';');
		contextService.create('q_1');
		const serializer = new NyalaQueryEditorSerializer();

		const serialized = serializer.serialize(input) ?? '';

		assert.deepStrictEqual(JSON.parse(serialized), { queryId: 'q_1' });
		assert.ok(!serialized.includes('alice'));
		assert.ok(!serialized.includes('s_a'));
		assert.ok(!serialized.includes('private.sqlite'));
		// N-202 does not put the SQL body into the window layout: a layout file must not become a
		// silent store for statements that may contain sensitive literals.
		assert.ok(!serialized.includes('sk-live-secret'));
		assert.ok(!serialized.includes('SELECT'));
	});

	test('deserializing restores the tab identity with no text and no binding', () => {
		connections.rows = [connectedRow('p_a', 's_a')];
		const serializer = new NyalaQueryEditorSerializer();

		const restored = serializer.deserialize(instantiationService, JSON.stringify({ queryId: 'q_1', text: 'SELECT 1;' })) as NyalaQueryEditorInput | undefined;
		store.add(restored!);

		assert.deepStrictEqual({
			text: restored?.getModel().getValue(),
			queryId: restored?.queryId,
			dirty: restored?.isDirty(),
			bound: contextService.get('q_1')?.isBound ?? false,
			execution: contextService.get('q_1')?.canExecute(connections.runtimeState) ?? false,
		}, { text: '', queryId: 'q_1', dirty: false, bound: false, execution: false });
	});

	test('save and save as share the filename, binding and dirty state across splits', async () => {
		connections.rows = [connectedRow('p_a', 's_a'), connectedRow('p_b', 's_b')];
		const input = createInput('q_a', '客户');
		const split = createInput('q_a');
		const other = createInput('q_b');
		await contextService.bind(input.getContext(), 'p_a');
		await contextService.bind(other.getContext(), 'p_b');
		const first = URI.file('/tmp/客户.sql');
		const second = URI.file('/tmp/客户副本.sql');
		const targets = [first, second];
		const writes: string[] = [];
		dialogs.showSaveDialog = async options => {
			assert.ok(options.defaultUri?.path.endsWith('.sql'));
			return targets.shift();
		};
		files.write = async (resource, value) => {
			writes.push(`${resource.path}:${value}`);
			return createFileStat(resource);
		};
		input.getModel().setValue('SELECT 1;');
		other.getModel().setValue('SELECT 99;');
		let labels = 0;
		store.add(split.onDidChangeLabel(() => labels++));
		assert.strictEqual(await input.save(1), input);
		assert.strictEqual(labels, 1);
		assert.deepStrictEqual([split.getName(), split.isDirty(), input.getName()], ['客户.sql', false, '客户.sql']);
		split.getModel().setValue('SELECT 2;');
		await split.save(2);
		await input.saveAs(1);
		assert.deepStrictEqual(writes, ['/tmp/客户.sql:SELECT 1;', '/tmp/客户.sql:SELECT 2;', '/tmp/客户副本.sql:SELECT 2;']);
		assert.deepStrictEqual([split.getName(), split.isDirty(), other.getName(), other.isDirty()], ['客户副本.sql', false, 'Query 1', true]);
		assert.deepStrictEqual([input.getContext().binding?.profileId, other.getContext().binding?.profileId], ['p_a', 'p_b']);
		assert.strictEqual(input.resource.toString(), 'nyala-query://local/q_a');
		const serializer = new NyalaQueryEditorSerializer();
		assert.deepStrictEqual(JSON.parse(serializer.serialize(input)!), { file: second.toString() });
	});

	test('restored SQL tabs share a fresh unbound document and load the latest file once on activation', async () => {
		const file = URI.file('/tmp/客户 #1.sql');
		const serializer = new NyalaQueryEditorSerializer();
		const original = createInput('before');
		connections.rows = [connectedRow('p_a', 's_a')];
		await contextService.bind(original.getContext(), 'p_a');
		original.setText('SELECT 1;');
		dialogs.showSaveDialog = async () => file;
		files.write = async resource => createFileStat(resource);
		await original.save(1);
		const serialized = serializer.serialize(original);
		assert.ok(serialized);
		assert.deepStrictEqual(JSON.parse(serialized), { file: file.toString() });
		original.dispose();

		let reads = 0;
		files.read = async resource => {
			reads++;
			return { ...createFileStat(resource), value: 'SELECT 2;', encoding: 'utf8' };
		};
		const restored = serializer.deserialize(instantiationService, serialized);
		const split = serializer.deserialize(instantiationService, serialized);
		assert.ok(restored instanceof NyalaQueryEditorInput && split instanceof NyalaQueryEditorInput);
		store.add(restored);
		store.add(split);
		assert.strictEqual(restored.document, split.document);
		assert.notStrictEqual(restored.queryId, original.queryId);
		assert.deepStrictEqual([restored.getName(), restored.isDirty(), restored.getContext().isBound, reads], ['客户 #1.sql', false, false, 0]);
		assert.strictEqual(serializer.serialize(restored), serialized);
		const { pane } = createPane();
		await Promise.all([pane.setInput(restored, undefined, {}, CancellationToken.None), split.resolve()]);
		assert.deepStrictEqual([pane.getText(), split.getModel().getValue(), restored.isDirty(), reads], ['SELECT 2;', 'SELECT 2;', false, 1]);
		assert.strictEqual(await documentService.openFile(file), restored.document);
		assert.strictEqual(reads, 1);
	});

	test('unreadable restored files cannot be overwritten by an empty buffer and can be retried', async () => {
		const file = URI.file('/tmp/offline.sql');
		const input = new NyalaQueryEditorSerializer().deserialize(instantiationService, JSON.stringify({ file: file.toString() }));
		assert.ok(input instanceof NyalaQueryEditorInput);
		store.add(input);
		let writes = 0;
		files.write = async resource => { writes++; return createFileStat(resource); };
		files.read = async () => { throw new Error('offline'); };
		await assert.rejects(input.resolve(), /offline/);
		assert.strictEqual(await input.save(1), undefined);
		assert.strictEqual(writes, 0);
		files.read = async resource => ({ ...createFileStat(resource), value: 'SELECT 4;', encoding: 'utf8' });
		await input.resolve();
		assert.strictEqual(input.getModel().getValue(), 'SELECT 4;');
	});

	test('invalid or remote layout entries cannot restore a local file', () => {
		const serializer = new NyalaQueryEditorSerializer();
		for (const file of ['https://example.org/a.sql', 'file://server/a.sql', 'file:///tmp/a.txt', 'file:///a.sql?query', 'file:///a.sql#fragment', '', 123]) {
			assert.strictEqual(serializer.deserialize(instantiationService, JSON.stringify({ file })), undefined);
		}
	});

	test('cancelling a destination or failing to write leaves SQL and connection available for retry', async () => {
		connections.rows = [connectedRow('p_a', 's_a')];
		const input = createInput();
		await contextService.bind(input.getContext(), 'p_a');
		input.getModel().setValue('SELECT 42;');
		const target = URI.file('/tmp/retry.sql');
		files.write = async () => { throw new Error('read-only folder'); };
		dialogs.showSaveDialog = async () => undefined;
		assert.strictEqual(await input.save(1), undefined);
		dialogs.showSaveDialog = async () => target;
		await assert.rejects(input.save(1), /read-only folder/);
		assert.deepStrictEqual([input.getName(), input.isDirty(), input.getModel().getValue(), input.getContext().binding?.profileId], ['Query 1', true, 'SELECT 42;', 'p_a']);
		assert.strictEqual(input.document.file, undefined);
		files.write = async resource => createFileStat(resource);
		assert.strictEqual(await input.save(1), input);
		input.getModel().setValue('SELECT 43;');
		dialogs.showSaveDialog = async () => URI.file('/tmp/copy.sql');
		files.write = async () => { throw new Error('disk full'); };
		await assert.rejects(input.saveAs(1), /disk full/);
		assert.deepStrictEqual([input.getName(), input.isDirty(), input.getModel().getValue()], ['retry.sql', true, 'SELECT 43;']);
	});

	test('a save only marks the snapshot written to disk clean, including after undo and revert', async () => {
		const input = createInput();
		const writing = new DeferredPromise<void>();
		const finish = new DeferredPromise<void>();
		dialogs.showSaveDialog = async () => URI.file('/tmp/query.sql');
		files.write = async (resource, value) => {
			assert.strictEqual(value, 'SELECT 1;');
			writing.complete();
			await finish.p;
			return createFileStat(resource);
		};
		const model = input.getModel();
		model.setValue('SELECT 1;');
		const saving = input.save(1);
		await writing.p;
		assert.deepStrictEqual([input.isDirty(), input.getName()], [true, 'Query 1']);
		model.pushEditOperations([], [{ range: model.getFullModelRange(), text: 'SELECT 2;' }], () => null);
		finish.complete();
		await saving;
		assert.deepStrictEqual([input.getName(), input.isDirty(), model.getValue()], ['query.sql', true, 'SELECT 2;']);
		await model.undo();
		assert.strictEqual(input.isDirty(), false);
		await model.redo();
		assert.strictEqual(input.isDirty(), true);
		await input.revert(1);
		assert.deepStrictEqual([model.getValue(), input.isDirty()], ['SELECT 1;', false]);
	});

	test('reopening a saved file loads the text without a connection, protects external edits and keeps one live owner', async () => {
		const file = URI.file('/tmp/日志.sql');
		const stat = createFileStat(file);
		files.read = async () => ({ ...stat, encoding: 'utf8', value: 'SELECT 7;\r\n' });
		const document = await documentService.openFile(file);
		const input = createInput(document.queryId);
		assert.deepStrictEqual([input.getName(), input.isDirty(), input.getContext().isBound, input.getModel().getValue()], ['日志.sql', false, false, 'SELECT 7;\r\n']);
		input.getModel().setValue('SELECT 8;');
		assert.strictEqual(await documentService.openFile(file), document);
		assert.ok(input.isDirty());
		const other = createInput('q_other');
		other.getModel().setValue('SELECT 9;');
		dialogs.showSaveDialog = async () => file;
		let writes = 0;
		files.write = async (resource, value, options) => {
			writes++;
			assert.strictEqual(options?.etag, stat.etag);
			assert.strictEqual(options?.mtime, stat.mtime);
			throw new Error('file modified since');
		};
		await assert.rejects(other.save(1), /already open/);
		assert.strictEqual(writes, 0);
		await assert.rejects(input.save(1), /file modified since/);
		assert.strictEqual(writes, 1);
		assert.strictEqual(input.isDirty(), true);
	});

	test('revert restores the text the tab was opened with and clears the dirty state', async () => {
		const input = createInput('q_1');
		input.setText('SELECT 1;');
		input.getModel().setValue('SELECT 2;');

		const dirtyBefore = input.isDirty();
		await input.revert(1);

		assert.deepStrictEqual({
			dirtyBefore,
			text: input.getModel().getValue(),
			dirtyAfter: input.isDirty(),
		}, { dirtyBefore: true, text: 'SELECT 1;', dirtyAfter: false });
	});

	test('table names never redirect the save dialog and only local SQL files can be written', async () => {
		const input = createInput('q_unsafe', '../private/folder');
		const home = URI.file('/work');
		dialogs.defaultFilePath = async () => home;
		let suggestion: string | undefined;
		dialogs.showSaveDialog = async options => {
			suggestion = options.defaultUri?.path;
			return URI.file('/work/shop.sqlite');
		};
		input.getModel().setValue('SELECT 1;');
		await assert.rejects(input.save(1), /local file/);
		assert.strictEqual(suggestion, '/work/Query.sql');
		await assert.rejects(documentService.openFile(URI.parse('https://example.invalid/query.sql')), /local file/);
		assert.strictEqual(input.isDirty(), true);
	});

	test('a late read cannot recreate a model or context after window disposal', async () => {
		const reading = new DeferredPromise<void>();
		const finish = new DeferredPromise<void>();
		files.read = async resource => {
			reading.complete();
			await finish.p;
			return { ...createFileStat(resource), encoding: 'utf8', value: 'SELECT 1;' };
		};
		const opening = documentService.openFile(URI.file('/tmp/late.sql'));
		await reading.p;
		documentService.dispose();
		finish.complete();
		assert.ok(await opening.then(() => false, isCancellationError));
		assert.strictEqual(documentService.documentListenerCount, 0);
	});

	test('closing a dirty query offers the standard save, discard and cancel choices', async () => {
		const input = createInput();
		const handler = input.closeHandler!;
		assert.strictEqual(handler.showConfirm(), false);
		assert.strictEqual(input.capabilities, EditorInputCapabilities.Untitled);
		input.getModel().setValue('SELECT 1;');
		assert.strictEqual(handler.showConfirm(), true);
		for (const choice of [ConfirmResult.CANCEL, ConfirmResult.DONT_SAVE]) {
			dialogs.showSaveConfirm = async names => {
				assert.deepStrictEqual(names, ['Query 1']);
				return choice;
			};
			assert.strictEqual(await handler.confirm([{ editor: input, groupId: 1 }]), choice);
		}
		dialogs.showSaveConfirm = async () => ConfirmResult.SAVE;
		dialogs.showSaveDialog = async () => undefined;
		assert.strictEqual(await handler.confirm([{ editor: input, groupId: 1 }]), ConfirmResult.CANCEL);
		assert.strictEqual(input.isDirty(), true);
		const target = URI.file('/tmp/on-close.sql');
		dialogs.showSaveDialog = async () => target;
		let writes = 0;
		files.write = async (resource, value) => {
			assert.strictEqual(resource.toString(), target.toString());
			assert.strictEqual(value, 'SELECT 1;');
			writes++;
			return createFileStat(resource);
		};
		assert.strictEqual(await handler.confirm([{ editor: input, groupId: 1 }]), ConfirmResult.DONT_SAVE);
		assert.strictEqual(writes, 1);
		assert.strictEqual(handler.showConfirm(), false);
	});

	test('shutdown prompts once per dirty document and vetoes cancelled, failed or incomplete saves', async () => {
		const lifecycle = instantiationService.invokeFunction(accessor => accessor.get(ILifecycleService));
		assert.ok(lifecycle instanceof TestLifecycleService);
		const shutdown = async () => {
			const event = new TestBeforeShutdownEvent();
			lifecycle.fireBeforeShutdown(event);
			return event.value;
		};
		const input = createInput();
		const split = createInput();
		assert.strictEqual(await shutdown(), false);
		input.getModel().setValue('SELECT 1;');
		let choice = ConfirmResult.CANCEL;
		dialogs.showSaveConfirm = async names => {
			assert.deepStrictEqual(names, ['Query 1']);
			return choice;
		};
		assert.strictEqual(await shutdown(), true);
		choice = ConfirmResult.SAVE;
		dialogs.showSaveDialog = async () => undefined;
		assert.strictEqual(await shutdown(), true);
		dialogs.showSaveDialog = async () => URI.file('/tmp/on-exit.sql');
		const errors: string[] = [];
		const notifications = instantiationService.invokeFunction(accessor => accessor.get(INotificationService));
		notifications.error = error => errors.push(String(error));
		files.write = async () => { throw new Error('write failed'); };
		assert.strictEqual(await shutdown(), true);
		assert.strictEqual(errors.length, 1);
		assert.ok(split.isDirty());
		choice = ConfirmResult.DONT_SAVE;
		assert.strictEqual(await shutdown(), false);
		choice = ConfirmResult.SAVE;
		files.write = async resource => createFileStat(resource);
		assert.strictEqual(await shutdown(), false);
		assert.strictEqual(split.isDirty(), false);
	});

	function createDrafts(root: URI, disk: IFileService): NyalaQueryDrafts {
		return store.add(new NyalaQueryDrafts(root, disk, instantiationService.invokeFunction(accessor => accessor.get(INotificationService))));
	}

	test('local drafts start off, contain only versioned SQL and restore once without a binding', async () => {
		const disk = createInMemoryFileService(store, 'file');
		const root = URI.file('/workspace-a/drafts');
		const drafts = createDrafts(root, disk);
		connections.rows = [connectedRow('profile-a', 'session-a')];
		const first = createInput('query_1');
		const split = createInput('query_1');
		await contextService.bind(first.getContext(), 'profile-a');
		store.add(drafts.track(first.document));
		first.getModel().setValue('SELECT \'草稿\';');
		await drafts.flush();
		assert.strictEqual(await disk.exists(root), false);
		await drafts.setEnabled(true);
		split.getModel().setValue('SELECT 42;');
		await drafts.flush();
		const resource = URI.joinPath(root, 'query_1.json');
		const content = (await disk.readFile(resource)).value.toString();
		assert.deepStrictEqual(JSON.parse(content), {
			schemaVersion: 1, queryId: 'query_1', documentVersion: first.getModel().getVersionId(), text: 'SELECT 42;'
		});
		assert.ok(drafts.isBackedUp(first.document));
		assert.deepStrictEqual(JSON.parse(new NyalaQueryEditorSerializer().serialize(first)!), { queryId: 'query_1' });
		await drafts.shutdown();
		first.dispose();
		split.dispose();

		const next = createDrafts(root, disk);
		let restored: NyalaQueryEditorInput | undefined;
		const open = async (id: string) => {
			if (documentService.peek(id)) {
				return documentService.peek(id);
			}
			restored = createInput(id);
			store.add(next.track(restored.document));
			return restored.document;
		};
		await next.restore(open);
		assert.strictEqual(restored, undefined);
		await next.setEnabled(true);
		await next.restore(open);
		const doc = documentService.peek('query_1');
		assert.ok(doc);
		assert.deepStrictEqual([doc.getModel().getValue(), doc.isDirty, doc.context.isBound, doc.file], ['SELECT 42;', true, false, undefined]);
		assert.ok(next.isBackedUp(doc));
		doc.getModel().setValue('SELECT 43;');
		await next.restore(open);
		assert.strictEqual(doc.getModel().getValue(), 'SELECT 43;');
	});

	test('clear cancels pending writes, keeps the current buffer and affects only the current workspace', async () => {
		const disk = createInMemoryFileService(store, 'file');
		const a = URI.file('/workspace-a/drafts');
		const b = URI.file('/workspace-b/drafts');
		const drafts = createDrafts(a, disk);
		const input = createInput();
		store.add(drafts.track(input.document));
		await drafts.setEnabled(true);
		input.getModel().setValue('SELECT 1;');
		await drafts.flush();
		await disk.writeFile(URI.joinPath(b, 'other.json'), VSBuffer.fromString('other workspace'));
		input.getModel().setValue('SELECT 2;');
		await drafts.clear();
		await drafts.flush();
		assert.strictEqual(await disk.exists(a), false);
		assert.strictEqual((await disk.readFile(URI.joinPath(b, 'other.json'))).value.toString(), 'other workspace');
		assert.ok(!drafts.isBackedUp(input.document));
		assert.strictEqual(input.getModel().getValue(), 'SELECT 2;');
		input.getModel().setValue('SELECT 3;');
		await drafts.flush();
		assert.ok(drafts.isBackedUp(input.document));
		await drafts.setEnabled(false);
		input.getModel().setValue('SELECT 4;');
		await drafts.flush();
		assert.strictEqual(await disk.exists(a), false);
	});

	test('an explicit save, discard or close retires a draft without persisting file edits', async () => {
		const disk = createInMemoryFileService(store, 'file');
		const root = URI.file('/workspace-a/drafts');
		const drafts = createDrafts(root, disk);
		await drafts.setEnabled(true);
		const input = createInput('draft');
		store.add(drafts.track(input.document));
		const resource = URI.joinPath(root, 'draft.json');
		input.getModel().setValue('SELECT 2;');
		await drafts.flush();
		assert.ok(await disk.exists(resource));
		await input.revert(1);
		await drafts.flush();
		assert.ok(!await disk.exists(resource));
		input.getModel().setValue('SELECT 3;');
		await drafts.flush();
		dialogs.showSaveDialog = async () => URI.file('/tmp/query.sql');
		files.write = async resource => createFileStat(resource);
		await input.save(1);
		input.getModel().setValue('SELECT 4;');
		await drafts.flush();
		assert.ok(!await disk.exists(resource));
		const closed = createInput('gone');
		store.add(drafts.track(closed.document));
		closed.getModel().setValue('SELECT 5;');
		await drafts.flush();
		closed.dispose();
		await drafts.flush();
		assert.ok(!await disk.exists(URI.joinPath(root, 'gone.json')));
	});

	test('only the current successfully written version can bypass the shutdown prompt', async () => {
		const lifecycle = instantiationService.invokeFunction(accessor => accessor.get(ILifecycleService));
		assert.ok(lifecycle instanceof TestLifecycleService);
		const scheme = instantiationService.invokeFunction(accessor => accessor.get(IEnvironmentService).workspaceStorageHome.scheme);
		const disk = createInMemoryFileService(store, scheme);
		instantiationService.stub(IFileService, disk);
		documentService.dispose();
		documentService = store.add(instantiationService.createInstance(NyalaQueryDocumentService));
		instantiationService.stub(INyalaQueryDocumentService, documentService);
		const shutdown = async () => {
			const event = new TestBeforeShutdownEvent();
			lifecycle.fireBeforeShutdown(event);
			return event.value;
		};
		dialogs.showSaveConfirm = async () => ConfirmResult.CANCEL;
		const input = createInput();
		await documentService.drafts.setEnabled(true);
		input.getModel().setValue('SELECT 1;');
		assert.strictEqual(await shutdown(), false);
		assert.ok(documentService.drafts.isBackedUp(input.document));
		const warnings: string[] = [];
		instantiationService.invokeFunction(accessor => accessor.get(INotificationService)).warn = message => warnings.push(String(message));
		disk.writeFile = async () => { throw new Error('no space left'); };
		input.getModel().setValue('SELECT 2;');
		assert.strictEqual(await shutdown(), true);
		assert.ok(!documentService.drafts.isBackedUp(input.document));
		assert.strictEqual(warnings.length, 1);
		await documentService.drafts.clear();
		assert.strictEqual(await shutdown(), true);
		assert.strictEqual(input.getModel().getValue(), 'SELECT 2;');
	});

	test('empty windows retain a content-free marker until the last draft is retired', async () => {
		const disk = createInMemoryFileService(store, 'file');
		const notifications = instantiationService.invokeFunction(accessor => accessor.get(INotificationService));
		const backups = instantiationService.invokeFunction(accessor => accessor.get(IWorkingCopyBackupService));
		const drafts = store.add(new NyalaQueryDrafts(URI.file('/empty/drafts'), disk, notifications, backups));
		const first = createInput('one');
		const second = createInput('two');
		store.add(drafts.track(first.document));
		store.add(drafts.track(second.document));
		await drafts.setEnabled(true);
		first.getModel().setValue('SELECT 1;');
		second.getModel().setValue('SELECT 2;');
		await drafts.flush();
		first.dispose();
		await drafts.flush();
		const markers = await backups.getBackups();
		assert.deepStrictEqual(markers.map(marker => marker.resource.toString()), ['nyala-drafts:/window']);
		await backups.discardBackups();
		await drafts.shutdown();
		assert.strictEqual((await backups.getBackups()).length, 1);
		await drafts.clear();
		assert.strictEqual((await backups.getBackups()).length, 0);
	});

	test('malformed drafts and a late restore after clear do not open or overwrite a query', async () => {
		const disk = createInMemoryFileService(store, 'file');
		const root = URI.file('/workspace/drafts');
		const drafts = createDrafts(root, disk);
		await drafts.setEnabled(true);
		const valid = { schemaVersion: 1, queryId: 'good', documentVersion: 2, text: 'SELECT 1;' };
		await disk.writeFile(URI.joinPath(root, 'broken.json'), VSBuffer.fromString('{'));
		await disk.writeFile(URI.joinPath(root, 'other.json'), VSBuffer.fromString(JSON.stringify(valid)));
		await disk.writeFile(URI.joinPath(root, 'future.json'), VSBuffer.fromString(JSON.stringify({ ...valid, queryId: 'future', schemaVersion: 2 })));
		const opened: string[] = [];
		await drafts.restore(async id => { opened.push(id); return undefined; });
		assert.strictEqual(opened.length, 0);
		await disk.writeFile(URI.joinPath(root, 'good.json'), VSBuffer.fromString(JSON.stringify(valid)));
		const input = createInput('good');
		store.add(drafts.track(input.document));
		await drafts.restore(async id => {
			opened.push(id);
			await drafts.clear();
			return input.document;
		});
		assert.deepStrictEqual(opened, ['good']);
		assert.strictEqual(input.getModel().getValue(), '');
		assert.ok(!input.isDirty());
	});

	test('clear waits for an in-flight write and cannot be undone by its completion', async () => {
		const disk = createInMemoryFileService(store, 'file');
		const root = URI.file('/workspace/drafts');
		const drafts = createDrafts(root, disk);
		const input = createInput();
		store.add(drafts.track(input.document));
		await drafts.setEnabled(true);
		const started = new DeferredPromise<void>();
		const resume = new DeferredPromise<void>();
		const write = disk.writeFile.bind(disk);
		disk.writeFile = async (...args) => {
			await started.complete();
			await resume.p;
			return write(...args);
		};
		input.getModel().setValue('SELECT 1;');
		const flush = drafts.flush();
		await started.p;
		const clear = drafts.clear();
		await resume.complete();
		await Promise.all([flush, clear]);
		assert.ok(!drafts.isBackedUp(input.document));
		assert.ok(!await disk.exists(root));
	});

	test('a corrupt serialized tab is refused instead of restoring something unexpected', () => {
		const serializer = new NyalaQueryEditorSerializer();

		assert.deepStrictEqual({
			notJson: serializer.deserialize(instantiationService, '{oops'),
			noId: serializer.deserialize(instantiationService, JSON.stringify({ text: 'SELECT 1;' })),
			badId: serializer.deserialize(instantiationService, JSON.stringify({ queryId: '../../etc/passwd' })),
		}, { notJson: undefined, noId: undefined, badId: undefined });
	});

	test('closing a tab releases its context and its model', () => {
		const input = createInput('q_1');
		const modelService = instantiationService.invokeFunction(accessor => accessor.get(IModelService));
		const model = input.getModel();
		contextService.create('q_1');
		const context = contextService.get('q_1');

		input.dispose();
		let contextDisposed = false;
		context!.onDidChangeBinding(() => { contextDisposed = true; });

		assert.deepStrictEqual({
			contextGone: contextService.get('q_1'),
			modelGone: modelService.getModel(model.uri),
			modelDisposed: model.isDisposed(),
			contextListenerAliveAfterDispose: contextDisposed,
		}, { contextGone: undefined, modelGone: null, modelDisposed: true, contextListenerAliveAfterDispose: false });
	});

	//#endregion
});
