/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append, Dimension, sharedMutationObserver } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DeferredPromise, installFakeRunWhenIdle } from '../../../../../base/common/async.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { Disposable, DisposableStore, toDisposable } from '../../../../../base/common/lifecycle.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { Action2, isIMenuItem, MenuId, MenuRegistry, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { getSelectionKeyboardEvent, IListService, ListService, WorkbenchAsyncDataTree } from '../../../../../platform/list/browser/listService.js';
import { INotificationService, NotificationMessage } from '../../../../../platform/notification/common/notification.js';
import { TestNotificationService } from '../../../../../platform/notification/test/common/testNotificationService.js';
import { IInputOptions, IPickOptions, IQuickInputService, IQuickPickItem, QuickInputType } from '../../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { InMemoryStorageService, IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { ActivitybarPart } from '../../../../browser/parts/activitybar/activitybarPart.js';
import { AccountsActivityActionViewItem, isAccountsActionVisible } from '../../../../browser/parts/globalCompositeBar.js';
import { getPinnedViewContainers } from '../../../../browser/parts/paneCompositeBar.js';
import { registerWorkbenchContribution2, WorkbenchContributionsRegistry, WorkbenchPhase } from '../../../../common/contributions.js';
import { Extensions as ViewExtensions, IViewContainersRegistry, IViewDescriptorService, IViewsRegistry, ViewContainerLocation } from '../../../../common/views.js';
import { IEditorGroup } from '../../../../services/editor/common/editorGroupsService.js';
import { ILifecycleService, LifecyclePhase, ShutdownReason } from '../../../../services/lifecycle/common/lifecycle.js';
import { IStatusbarEntry, IStatusbarEntryAccessor, IStatusbarService, StatusbarAlignment } from '../../../../services/statusbar/browser/statusbar.js';
import { ITestInstantiationService, TestLifecycleService, workbenchInstantiationService } from '../../../../test/browser/workbenchTestServices.js';
import { NYALA_ADD_SQLITE_CONNECTION_COMMAND_ID, NYALA_HELLO_COMMAND_ID, NyalaStatusContribution, addProfileForUri } from '../../bootstrap/browser/nyala.contribution.js';
import { applyNyalaActivityBarDefaults, NYALA_CONNECTIONS_CONTAINER_ID } from '../../bootstrap/browser/nyalaActivityBar.js';
import { connectionMenuActions, generateSelect, NYALA_ADD_MYSQL_CONNECTION_COMMAND_ID, NYALA_ADD_POSTGRESQL_CONNECTION_COMMAND_ID } from '../../bootstrap/browser/nyalaConnectionMenu.js';
import { NYALA_CONNECTIONS_VIEW_ID, NyalaConnectionsView } from '../../bootstrap/browser/nyalaConnectionsView.js';
import { INyalaCatalog, INyalaConnectionHandle, INyalaConnectionService, INyalaConnectionState, NyalaConnectionStatus } from '../../connections/common/nyalaConnectionService.js';
import { INyalaConnectionNode, NyalaConnectionNodeKind, NyalaConnectionsDataSource } from '../../connections/browser/nyalaConnectionsTree.js';
import { NyalaObjectEditor, NyalaObjectInput } from '../../connections/browser/nyalaObjectEditor.js';
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { INyalaQueryExecutionService } from '../../query/common/nyalaQueryExecutionService.js';
import { NYALA_RESULTS_CONTAINER_ID, NyalaPanelDefaultsContribution } from '../../query/browser/nyalaResults.contribution.js';
import { INyalaMetadataDescribeResult, INyalaMetadataListObjectsResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaRuntimeState } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';

/** Registers into one registry with the service-typed signature the module-level helper uses. */
function registerContribution(registry: WorkbenchContributionsRegistry): void {
	const register = registry.registerWorkbenchContribution2.bind(registry) as typeof registerWorkbenchContribution2;
	register(NyalaStatusContribution.ID, NyalaStatusContribution, WorkbenchPhase.AfterRestored);
}
const READY_MESSAGE = 'Nyala Studio Workbench is ready.';
const EMPTY_VIEW_MESSAGE = 'No connections yet. Right-click here to add a database connection.';

/**
 * Models a window reload: the renderer fires `onWillShutdown` with
 * `ShutdownReason.RELOAD` and then `onDidShutdown`, which is when the
 * contributions registry disposes every contribution it created.
 */
class TestReloadLifecycleService extends TestLifecycleService {

	private readonly didShutdown = this._register(new Emitter<void>());
	override get onDidShutdown(): Event<void> { return this.didShutdown.event; }

	reload(): void {
		this.fireShutdown(ShutdownReason.RELOAD);
		this.didShutdown.fire();
	}
}

class TestNyalaConnectionsView extends NyalaConnectionsView {
	renderBodyForTest(container: HTMLElement): void { this.renderBody(container); }
	layoutBodyForTest(height: number, width: number): void { this.layoutBody(height, width); }
	onDidOpenForTest(element: INyalaConnectionNode | undefined): Promise<void> { return this.onDidOpen(element); }
}

interface IRecordedStatusbarEntry {
	readonly id: string;
	readonly alignment: StatusbarAlignment;
	readonly entry: IStatusbarEntry;
}

function createStatusbar() {
	const live = new Set<IRecordedStatusbarEntry>();
	const counts = { added: 0, disposed: 0 };
	const service = {
		addEntry(entry: IStatusbarEntry, id: string, alignment: StatusbarAlignment): IStatusbarEntryAccessor {
			const record = { id, alignment, entry };
			live.add(record);
			counts.added++;
			return {
				update: () => { },
				dispose: () => {
					counts.disposed++;
					live.delete(record);
				}
			};
		}
	};
	const snapshot = () => ({
		...counts,
		live: [...live].map(({ id, alignment, entry }) => ({
			id,
			alignment,
			text: entry.text,
			command: typeof entry.command === 'string' ? entry.command : entry.command?.id
		}))
	});
	return { service, snapshot };
}

const NYALA_STATUS_ENTRY = {
	id: NyalaStatusContribution.ID,
	alignment: StatusbarAlignment.LEFT,
	text: 'Nyala',
	command: NYALA_HELLO_COMMAND_ID
};

/**
 * A Connections service the view can be driven through without a runtime: it holds the rows the
 * live service would hold and fires the same events, so the view and tree see what a real window
 * sees.
 */
class FakeConnectionService implements INyalaConnectionService {

	declare readonly _serviceBrand: undefined;

	readonly changes = new Emitter<void>();
	readonly onDidChangeConnections = this.changes.event;
	readonly runtimeChanges = new Emitter<INyalaRuntimeState>();
	readonly onDidChangeRuntime = this.runtimeChanges.event;
	readonly catalogs = new Map<string, INyalaCatalog>();
	readonly pages: (INyalaMetadataListObjectsResult | Promise<INyalaMetadataListObjectsResult> | Error)[] = [];
	rows: INyalaConnectionState[] = [];
	runtimeState: INyalaRuntimeState = { generation: 1, status: 'ready' };
	canUsePostgreSQL = false;
	canUseMySQL = false;
	/** Everything the view or the tree asked this service to do, in order. */
	readonly calls: string[] = [];
	describeFailure: string | undefined;
	description: INyalaMetadataDescribeResult | undefined;

	get connections(): readonly INyalaConnectionState[] {
		return this.rows;
	}

	setRows(rows: INyalaConnectionState[]): void {
		this.rows = rows;
		this.changes.fire();
	}

	setRuntime(state: INyalaRuntimeState): void {
		this.runtimeState = state;
		this.runtimeChanges.fire(state);
	}

	async addProfile(): Promise<string> {
		this.calls.push('addProfile');
		return 'p_1';
	}

	async restoreProfiles(): Promise<void> { }

	async refreshRuntime(): Promise<INyalaRuntimeState> {
		this.calls.push('refreshRuntime');
		return this.runtimeState;
	}

	async connect(profileId: string): Promise<void> {
		this.calls.push(`connect:${profileId}`);
	}

	async disconnect(profileId: string): Promise<void> {
		this.calls.push(`disconnect:${profileId}`);
	}

	async refresh(profileId: string): Promise<void> {
		this.calls.push(`refresh:${profileId}`);
	}

	catalog(profileId: string): INyalaCatalog | undefined {
		return this.catalogs.get(profileId);
	}

	async listObjects(handle: INyalaConnectionHandle, kinds: readonly ('schema' | 'table' | 'view' | 'index')[], cursor?: string, schema?: string, filter?: string): Promise<INyalaMetadataListObjectsResult> {
		this.calls.push(`list:${handle.sessionId}:${kinds.join(',')}:${cursor ?? 'first'}${schema ? ':' + schema : ''}${filter ? ':' + filter : ''}`);
		const page = this.pages.shift();
		if (!page || page instanceof Error) {
			throw page ?? new Error('Unexpected metadata request');
		}
		return page;
	}

	async describe(_handle: INyalaConnectionHandle, object: { name: string; schema?: string }): Promise<INyalaMetadataDescribeResult> {
		this.calls.push(`describe:${object.schema ? object.schema + '.' : ''}${object.name}`);
		if (this.describeFailure) {
			throw new Error(this.describeFailure);
		}
		return this.description ?? { columns: [{ ordinal: 0, name: 'id', nativeType: 'INTEGER', nullable: false, primaryKey: true }] };
	}

	dispose(): void {
		this.changes.dispose();
		this.runtimeChanges.dispose();
	}
}

const HANDLE: INyalaConnectionHandle = { profileId: 'p_1', sessionId: 's_1', sessionGeneration: 1, runtimeGeneration: 1 };
const POSTGRES_PROFILE = {
	profileId: 'p_1', displayName: 'inventory @ pg.example.test:5432 (reader)',
	target: { driver: 'postgresql', host: 'pg.example.test', port: 5432, database: 'inventory', user: 'reader', sslMode: 'verify-full', readOnly: true }
} as const;
const MYSQL_PROFILE = {
	profileId: 'p_1', displayName: 'inventory @ db.example.test:3306 (reader)',
	target: { ...POSTGRES_PROFILE.target, driver: 'mysql', host: 'db.example.test', port: 3306 }
} as const;

function profileState(status: NyalaConnectionStatus, extra: Partial<INyalaConnectionState> = {}): INyalaConnectionState {
	return {
		profile: { profileId: 'p_1', displayName: 'demo.sqlite', target: { driver: 'sqlite', path: '/tmp/demo.sqlite', readOnly: true } },
		status,
		...extra,
	};
}

/** The rows the tree currently has in the DOM, as name / description pairs. */
function renderedRows(container: HTMLElement): { name: string; description: string }[] {
	return [...container.querySelectorAll('.monaco-list-row')].map(row => ({
		name: (row.querySelector('.label-name')?.textContent ?? '').trim(),
		description: (row.querySelector('.label-description')?.textContent ?? '').trim(),
	}));
}

/** The virtualized list fills on a frame, so wait for the expected row count. */
async function whenRows(container: HTMLElement, expected: number): Promise<void> {
	if (renderedRows(container).length === expected) {
		return;
	}
	const disposables = new DisposableStore();
	try {
		const changes = sharedMutationObserver.observe(container, disposables, { childList: true, subtree: true });
		await Event.toPromise(Event.filter(changes, () => renderedRows(container).length === expected));
	} finally {
		disposables.dispose();
	}
}

// Rows render before updateChildren resolves and restores selection and scroll.
function afterTreeUpdate(): Promise<void> {
	return new Promise(resolve => mainWindow.requestAnimationFrame(() => resolve()));
}

suite('Nyala panel defaults', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const key = 'workbench.panel.pinnedPanels';
	const original = ['workbench.panel.markers', 'workbench.panel.output', 'workbench.panel.repl', 'terminal', 'workbench.panel.testResults', NYALA_RESULTS_CONTAINER_ID, '~remote.forwardedPortsContainer']
		.map((id, order) => ({ id, order, pinned: true, visible: false }));
	const expected = [NYALA_RESULTS_CONTAINER_ID, 'workbench.panel.output'];

	test('pins SQL Results first and Output second while keeping other panels available', () => {
		const storage = store.add(new InMemoryStorageService());
		new NyalaPanelDefaultsContribution(storage);
		const panels = getPinnedViewContainers(storage, key);
		assert.deepStrictEqual(panels.filter(item => item.pinned).map(item => item.id), expected);
		assert.ok(original.every(item => panels.some(panel => panel.id === item.id)));
	});

	test('migrates the previous panel order once and keeps extension panels and later choices', () => {
		const storage = store.add(new InMemoryStorageService());
		const extra = { id: 'extension.logs', pinned: true };
		storage.store(key, JSON.stringify([...original, extra]), StorageScope.PROFILE, StorageTarget.USER);
		new NyalaPanelDefaultsContribution(storage);
		assert.deepStrictEqual(getPinnedViewContainers(storage, key).filter(item => item.pinned).map(item => item.id), [...expected, extra.id]);
		storage.store(key, JSON.stringify(original), StorageScope.PROFILE, StorageTarget.USER);
		new NyalaPanelDefaultsContribution(storage);
		assert.strictEqual(storage.get(key, StorageScope.PROFILE), JSON.stringify(original));
	});

	test('keeps customized profiles and workspace-specific panels', () => {
		const storage = store.add(new InMemoryStorageService());
		const custom = JSON.stringify([...original].reverse());
		storage.store(key, custom, StorageScope.PROFILE, StorageTarget.USER);
		storage.store(key, '[]', StorageScope.WORKSPACE, StorageTarget.MACHINE);
		new NyalaPanelDefaultsContribution(storage);
		assert.strictEqual(storage.get(key, StorageScope.PROFILE), custom);
		assert.deepStrictEqual(getPinnedViewContainers(storage, key), []);
	});
});

suite('Nyala activity bar', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const key = ActivitybarPart.pinnedViewContainersKey;
	const oldPins = ['workbench.view.explorer', 'workbench.view.search', 'workbench.view.scm', 'workbench.view.debug', 'workbench.view.extensions', NYALA_CONNECTIONS_CONTAINER_ID]
		.map((id, order) => ({ id, order, pinned: true, visible: false }));
	const expected = [NYALA_CONNECTIONS_CONTAINER_ID, 'workbench.view.explorer', 'workbench.view.extensions'];

	test('a fresh profile pins just the three primary views with Connections first', () => {
		const storage = store.add(new InMemoryStorageService());
		applyNyalaActivityBarDefaults(storage);
		assert.strictEqual(isAccountsActionVisible(storage), false);
		const pins = getPinnedViewContainers(storage, key);
		assert.deepStrictEqual(pins.filter(item => item.pinned).map(item => item.id), expected);
		assert.strictEqual(pins.length, oldPins.length);
	});

	test('hides Accounts on previously migrated profiles without resetting pins or a later opt-in', () => {
		const storage = store.add(new InMemoryStorageService());
		storage.store('nyala.activityBar.defaults.v1', true, StorageScope.PROFILE, StorageTarget.USER);
		storage.store(key, JSON.stringify(oldPins), StorageScope.PROFILE, StorageTarget.USER);
		assert.strictEqual(applyNyalaActivityBarDefaults(storage), false);
		assert.strictEqual(isAccountsActionVisible(storage), false);
		assert.strictEqual(storage.get(key, StorageScope.PROFILE), JSON.stringify(oldPins));

		storage.store(AccountsActivityActionViewItem.ACCOUNTS_VISIBILITY_PREFERENCE_KEY, true, StorageScope.PROFILE, StorageTarget.USER);
		applyNyalaActivityBarDefaults(storage);
		assert.strictEqual(isAccountsActionVisible(storage), true);
	});

	test('upgrades the previous default once and preserves added views and later user changes', () => {
		const storage = store.add(new InMemoryStorageService());
		const extra = { id: 'extension.custom', order: 7, pinned: true, visible: true };
		storage.store(key, JSON.stringify([...oldPins, extra]), StorageScope.PROFILE, StorageTarget.USER);
		applyNyalaActivityBarDefaults(storage);
		assert.deepStrictEqual(getPinnedViewContainers(storage, key).filter(item => item.pinned).map(item => item.id), [...expected, extra.id]);
		storage.store(key, JSON.stringify(oldPins), StorageScope.PROFILE, StorageTarget.USER);
		applyNyalaActivityBarDefaults(storage);
		assert.strictEqual(storage.get(key, StorageScope.PROFILE), JSON.stringify(oldPins));
	});

	test('leaves customized profiles and window-specific pins alone', () => {
		const storage = store.add(new InMemoryStorageService());
		const custom = JSON.stringify([...oldPins].reverse());
		storage.store(key, custom, StorageScope.PROFILE, StorageTarget.USER);
		storage.store(key, '[]', StorageScope.WORKSPACE, StorageTarget.MACHINE);
		applyNyalaActivityBarDefaults(storage);
		assert.strictEqual(storage.get(key, StorageScope.PROFILE), custom);
		assert.strictEqual(storage.get(key, StorageScope.WORKSPACE), '[]');
	});
});

suite('Nyala bootstrap contribution', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	setup(() => {
		// Restored-phase contributions are created when idle; run them synchronously.
		store.add(installFakeRunWhenIdle((_targetWindow, runner) => {
			runner({ didTimeout: false, timeRemaining: () => 50 });
			return Disposable.None;
		}));
	});

	/**
	 * Boots one renderer: a fresh contributions registry and services, the Nyala
	 * status contribution registered as the module does, and the lifecycle driven
	 * up to `Restored`.
	 */
	async function openWindow(statusbar: ReturnType<typeof createStatusbar>) {
		const lifecycle = store.add(new TestReloadLifecycleService());
		lifecycle.usePhases = true;
		const instantiationService = workbenchInstantiationService(undefined, store);
		instantiationService.stub(ILifecycleService, lifecycle);
		instantiationService.stub(IStatusbarService, statusbar.service);

		const registry = store.add(new WorkbenchContributionsRegistry());
		registerContribution(registry);
		registry.start(instantiationService);
		lifecycle.phase = LifecyclePhase.Starting;
		lifecycle.phase = LifecyclePhase.Ready;
		lifecycle.phase = LifecyclePhase.Restored;
		await registry.whenRestored;

		return { lifecycle, registry };
	}

	/** A window's services, with a Connections service the test controls. */
	function createWindowServices(connections: INyalaConnectionService, overrides: (instantiationService: ITestInstantiationService) => void = () => { }): ITestInstantiationService {
		const instantiationService = workbenchInstantiationService(undefined, store);
		instantiationService.stub(INyalaConnectionService, connections);
		instantiationService.stub(IViewDescriptorService, new class extends mock<IViewDescriptorService>() {
			override readonly onDidChangeLocation = Event.None;
			override getViewLocationById() { return ViewContainerLocation.Sidebar; }
		}());
		overrides(instantiationService);
		return instantiationService;
	}

	function renderConnectionsView(instantiationService: ITestInstantiationService) {
		const container = append(mainWindow.document.body, $('.pane-body'));
		store.add(toDisposable(() => container.remove()));
		const view = store.add(instantiationService.createInstance(TestNyalaConnectionsView, { id: NYALA_CONNECTIONS_VIEW_ID, title: 'Connections' }));
		view.renderBodyForTest(container);
		view.layoutBodyForTest(300, 400);
		return { view, container };
	}

	test('registers the command, palette entry, view container and view exactly once', () => {
		const viewContainers = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry);
		const views = Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry);
		const container = viewContainers.get(NYALA_CONNECTIONS_CONTAINER_ID);
		const title = MenuRegistry.getCommand(NYALA_HELLO_COMMAND_ID)?.title;

		assert.deepStrictEqual({
			command: !!CommandsRegistry.getCommand(NYALA_HELLO_COMMAND_ID),
			title: typeof title === 'string' ? title : title?.value,
			paletteEntries: MenuRegistry.getMenuItems(MenuId.CommandPalette).filter(item => isIMenuItem(item) && item.command.id === NYALA_HELLO_COMMAND_ID).length,
			containerLocation: container && viewContainers.getViewContainerLocation(container),
			sidebarContainers: viewContainers.getViewContainers(ViewContainerLocation.Sidebar).filter(c => c.id === NYALA_CONNECTIONS_CONTAINER_ID).length,
			views: container && views.getViews(container).map(view => view.id),
			viewContainer: views.getViewContainer(NYALA_CONNECTIONS_VIEW_ID)?.id,
		}, {
			command: true,
			title: 'Nyala: Hello Workbench',
			paletteEntries: 1,
			containerLocation: ViewContainerLocation.Sidebar,
			sidebarContainers: 1,
			views: [NYALA_CONNECTIONS_VIEW_ID],
			viewContainer: NYALA_CONNECTIONS_CONTAINER_ID,
		});
	});

	test('a second registration of the same command, container or view cannot duplicate them', () => {
		const viewContainers = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry);
		const views = Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry);
		const container = viewContainers.get(NYALA_CONNECTIONS_CONTAINER_ID)!;
		const view = views.getView(NYALA_CONNECTIONS_VIEW_ID)!;

		assert.throws(() => registerAction2(class extends Action2 {
			constructor() { super({ id: NYALA_HELLO_COMMAND_ID, title: { value: 'Duplicate', original: 'Duplicate' }, f1: true }); }
			override run(): void { }
		}), /Cannot register two commands with the same id: nyala\.hello/);
		assert.strictEqual(viewContainers.registerViewContainer({ ...container }, ViewContainerLocation.Sidebar), container);
		assert.throws(() => views.registerViews([{ ...view }], container), /already registered/);

		assert.deepStrictEqual({
			paletteEntries: MenuRegistry.getMenuItems(MenuId.CommandPalette).filter(item => isIMenuItem(item) && item.command.id === NYALA_HELLO_COMMAND_ID).length,
			sidebarContainers: viewContainers.getViewContainers(ViewContainerLocation.Sidebar).filter(c => c.id === NYALA_CONNECTIONS_CONTAINER_ID).length,
			views: views.getViews(container).map(view => view.id),
		}, { paletteEntries: 1, sidebarContainers: 1, views: [NYALA_CONNECTIONS_VIEW_ID] });
	});

	test('running Nyala: Hello Workbench repeatedly shows the ready notification each time', () => {
		const messages: NotificationMessage[] = [];
		const instantiationService = workbenchInstantiationService(undefined, store);
		instantiationService.stub(INotificationService, new class extends TestNotificationService {
			override info(message: NotificationMessage) {
				messages.push(message);
				return super.info(message);
			}
		}());
		const handler = CommandsRegistry.getCommand(NYALA_HELLO_COMMAND_ID)!.handler;

		instantiationService.invokeFunction(accessor => handler(accessor));
		instantiationService.invokeFunction(accessor => handler(accessor));

		assert.deepStrictEqual(messages, [READY_MESSAGE, READY_MESSAGE]);
	});

	test('status entry is added once after restore and re-registration does not add another', async () => {
		const statusbar = createStatusbar();
		const { registry } = await openWindow(statusbar);

		registerContribution(registry);

		assert.ok(registry.getWorkbenchContribution(NyalaStatusContribution.ID) instanceof NyalaStatusContribution);
		assert.deepStrictEqual(statusbar.snapshot(), { added: 1, disposed: 0, live: [NYALA_STATUS_ENTRY] });
	});

	test('Reload Window disposes the status entry and the reloaded window recreates exactly one', async () => {
		const statusbar = createStatusbar();
		const states: ReturnType<typeof statusbar.snapshot>[] = [];

		const first = await openWindow(statusbar);
		states.push(statusbar.snapshot());

		first.lifecycle.reload();
		states.push(statusbar.snapshot());

		const second = await openWindow(statusbar);
		states.push(statusbar.snapshot());

		second.lifecycle.reload();
		states.push(statusbar.snapshot());

		assert.deepStrictEqual(states, [
			{ added: 1, disposed: 0, live: [NYALA_STATUS_ENTRY] },
			{ added: 1, disposed: 1, live: [] },
			{ added: 2, disposed: 1, live: [NYALA_STATUS_ENTRY] },
			{ added: 2, disposed: 2, live: [] },
		]);
	});

	test('disposing the status contribution twice releases its entry once', () => {
		const statusbar = createStatusbar();
		const instantiationService = workbenchInstantiationService(undefined, store);
		instantiationService.stub(IStatusbarService, statusbar.service);

		const contribution = instantiationService.createInstance(NyalaStatusContribution);
		contribution.dispose();
		contribution.dispose();

		assert.deepStrictEqual(statusbar.snapshot(), { added: 1, disposed: 1, live: [] });
	});

	//#region Add-connection command

	test('registers the add-connection command and the add flow only accepts local files', async () => {
		const connections = new FakeConnectionService();
		const instantiationService = createWindowServices(connections);
		const messages: NotificationMessage[] = [];
		instantiationService.stub(INotificationService, new class extends TestNotificationService {
			override warn(message: NotificationMessage) { messages.push(message); return super.warn(message); }
		}());

		assert.ok(CommandsRegistry.getCommand(NYALA_ADD_SQLITE_CONNECTION_COMMAND_ID), 'the palette entry exists');

		await instantiationService.invokeFunction(accessor => addProfileForUri(accessor.get(INyalaConnectionService), accessor.get(INotificationService), URI.parse('https://example.com/demo.sqlite')));
		assert.deepStrictEqual({ calls: connections.calls, warned: messages.length }, { calls: [], warned: 1 }, 'a remote URI is refused before a profile exists');

		await instantiationService.invokeFunction(accessor => addProfileForUri(accessor.get(INyalaConnectionService), accessor.get(INotificationService), URI.file('/tmp/demo.sqlite')));
		assert.deepStrictEqual(connections.calls, ['addProfile', 'connect:p_1'], 'a local file becomes one profile and one connect');
	});

	test('MySQL has its own availability gate, defaults to verified TLS and keeps the password separate', async () => {
		const connections = store.add(new FakeConnectionService());
		const services = createWindowServices(connections);
		const canAdd = () => services.invokeFunction(connectionMenuActions, null).find(action => action.id === NYALA_ADD_MYSQL_CONNECTION_COMMAND_ID)?.enabled;
		connections.canUsePostgreSQL = true;
		assert.strictEqual(canAdd(), false);
		connections.canUsePostgreSQL = false;
		connections.canUseMySQL = true;
		assert.strictEqual(canAdd(), true);
		const inputs: IInputOptions[] = [];
		const values = ['db.example.test', '3306', 'inventory', 'reader', 'test-input'];
		const labels: string[] = [];
		services.stub(IQuickInputService, {
			async input(options: IInputOptions) {
				inputs.push(options);
				return values.shift();
			},
			async pick(options: IQuickPickItem[], pick: IPickOptions<IQuickPickItem>) {
				labels.push(...options.map(option => option.label));
				return pick.activeItem;
			}
		});
		let added: unknown[] = [];
		connections.addProfile = async (...args: unknown[]) => { added = args; return 'p_1'; };
		const handler = CommandsRegistry.getCommand(NYALA_ADD_MYSQL_CONNECTION_COMMAND_ID)!.handler;
		await services.invokeFunction(accessor => handler(accessor));
		assert.deepStrictEqual(inputs.map(option => option.title), ['MySQL: Host', 'MySQL: Port', 'MySQL: Database', 'MySQL: User', 'MySQL: Password']);
		assert.deepStrictEqual(inputs.map(option => option.value), ['127.0.0.1', '3306', '', '', undefined]);
		assert.ok(await inputs[2].validateInput?.('db.invalid'));
		assert.ok(await inputs[3].validateInput?.('a'.repeat(33)));
		assert.strictEqual(inputs[4].password, true);
		assert.deepStrictEqual(labels, ['verify-full']);
		assert.deepStrictEqual(added, [{ displayName: MYSQL_PROFILE.displayName, target: MYSQL_PROFILE.target }, 'test-input']);
		assert.deepStrictEqual(connections.calls, ['connect:p_1']);
	});

	test('PostgreSQL prompts for a masked password after selecting TLS and cancellation leaves no profile', async () => {
		const connections = store.add(new FakeConnectionService());
		connections.canUsePostgreSQL = true;
		const services = createWindowServices(connections);
		const handler = CommandsRegistry.getCommand(NYALA_ADD_POSTGRESQL_CONNECTION_COMMAND_ID)!.handler;
		const inputs: IInputOptions[] = [];
		const modes: string[][] = [];
		const hiding = store.add(new Emitter<void>());
		const box = { type: QuickInputType.InputBox, value: '', onWillHide: hiding.event };
		let values: (string | undefined)[] = ['pg.example.test', '5432', 'inventory', 'reader', undefined];
		services.stub(IQuickInputService, {
			currentQuickInput: box,
			async input(options: IInputOptions) {
				inputs.push(options);
				const value = values.shift();
				if (options.password) {
					box.value = value ?? 'cancelled-input';
					await Promise.resolve();
					hiding.fire();
				}
				return value;
			},
			async pick(options: IQuickPickItem[], pick: IPickOptions<IQuickPickItem>) {
				modes.push(options.map(option => option.label));
				return pick.activeItem;
			}
		});
		await services.invokeFunction(accessor => handler(accessor));
		assert.deepStrictEqual(connections.calls, []);
		assert.strictEqual(box.value, '');
		assert.deepStrictEqual(inputs.map(input => input.value), ['127.0.0.1', '5432', 'postgres', '', undefined]);
		assert.strictEqual(inputs[4].password, true);
		assert.ok(await inputs[0].validateInput?.('user@host'));
		assert.ok(await inputs[1].validateInput?.('65536'));
		values = ['::1', '5432', 'inventory', 'reader', 'accepted-input'];
		await services.invokeFunction(accessor => handler(accessor));
		assert.strictEqual(box.value, '');
		assert.deepStrictEqual(modes, [['verify-full'], ['verify-full', 'disable']]);
		assert.deepStrictEqual(connections.calls, ['addProfile', 'connect:p_1']);
	});

	//#endregion

	//#region Connections tree rows

	/** Builds the tree model over a fake service, exactly as the view does. */
	function createDataSource(connections: FakeConnectionService): NyalaConnectionsDataSource {
		const dataSource = new NyalaConnectionsDataSource();
		dataSource.attach(connections);
		return dataSource;
	}

	function labels(rows: readonly INyalaConnectionNode[]): { label: string; description?: string }[] {
		return rows.map(({ label, description }) => ({ label, description }));
	}

	function partialCatalog(): INyalaCatalog {
		return { tables: ['mixed_page'], views: [], indexes: [], partial: true };
	}

	function createPagedConnections(): FakeConnectionService {
		const connections = store.add(new FakeConnectionService());
		connections.rows = [profileState('connected', { handle: HANDLE })];
		connections.catalogs.set(HANDLE.profileId, partialCatalog());
		return connections;
	}

	function tablePage(names: string[], nextCursor: string | null = null): INyalaMetadataListObjectsResult {
		return { objects: names.map(name => ({ kind: 'table', name })), hasMore: nextCursor !== null, nextCursor };
	}

	test('one Profile row per connection, and a profile without a session shows what to do next', async () => {
		const connections = new FakeConnectionService();
		connections.rows = [profileState('disconnected')];
		const dataSource = createDataSource(connections);

		const [profile] = await dataSource.getChildren(connections);
		assert.deepStrictEqual(labels([profile]), [{ label: 'demo.sqlite', description: '/tmp/demo.sqlite' }]);
		assert.deepStrictEqual(labels(await dataSource.getChildren(profile)), [{ label: 'Not connected', description: '/tmp/demo.sqlite' }]);
	});

	test('a connected profile expands into Tables, Views and Indexes and lists its catalog', async () => {
		const connections = new FakeConnectionService();
		connections.rows = [profileState('connected', { handle: HANDLE })];
		connections.catalogs.set('p_1', { tables: ['customers'], views: ['recent_orders'], indexes: ['customers_by_name'] });
		const dataSource = createDataSource(connections);

		const [profile] = await dataSource.getChildren(connections);
		assert.deepStrictEqual(labels(await dataSource.getChildren(profile)), [
			{ label: 'Tables', description: undefined },
			{ label: 'Views', description: undefined },
			{ label: 'Indexes', description: undefined },
		]);

		const [tables, views, indexes] = await dataSource.getChildren(profile);
		assert.deepStrictEqual((await dataSource.getChildren(views)).map(row => row.objectName), ['recent_orders']);
		assert.deepStrictEqual((await dataSource.getChildren(indexes)).map(row => row.objectName), ['customers_by_name']);
		const [customers] = await dataSource.getChildren(tables);
		assert.deepStrictEqual(labels([customers]), [{ label: 'customers', description: undefined }]);
		assert.deepStrictEqual(connections.calls, [], 'a complete catalog needs no more metadata requests');
		assert.deepStrictEqual(labels(await dataSource.getChildren(customers)), [{ label: 'id', description: 'INTEGER, primary key' }]);
		assert.deepStrictEqual(connections.calls, ['describe:customers'], 'columns are fetched through the service, once');
	});

	test('object tabs are scoped by session and schema, and never expose a persisted resource', () => {
		const input = store.add(new NyalaObjectInput({ handle: HANDLE, schema: 'catalog', name: 'items' }, 'Books'));
		assert.strictEqual(input.resource, undefined);
		assert.ok(input.refersTo({ handle: { ...HANDLE }, schema: 'catalog', name: 'items', column: 'id' }));
		assert.ok(!input.refersTo({ handle: HANDLE, schema: 'other', name: 'items' }));
		assert.ok(!input.refersTo({ handle: { ...HANDLE, sessionId: 's_2' }, schema: 'catalog', name: 'items' }));
		assert.ok(!input.refersTo({ handle: { ...HANDLE, runtimeGeneration: 2 }, schema: 'catalog', name: 'items' }));
	});

	test('object details render as text, reveal the requested column and clear on disconnect', async () => {
		const connections = createPagedConnections();
		connections.description = {
			columns: [{ ordinal: 0, name: 'code', nativeType: 'INT', nullable: false, defaultValue: '7', comment: '<script>text</script>' }],
			details: {
				comment: 'Catalog fixture', ddl: 'CREATE TABLE "books" ("code" INT)', ddlSource: 'reconstructed',
				rowCount: '24', estimated: true, sizeBytes: '12345',
				constraints: [{ name: 'author', kind: 'foreign', definition: 'REFERENCES authors (id)' }],
				indexes: [{ name: 'by_id', unique: true, definition: 'UNIQUE (id)' }],
			}
		};
		let clipboard: string | undefined;
		const services = createWindowServices(connections, service => {
			service.stub(INyalaQueryContextService, new class extends mock<INyalaQueryContextService>() { }());
			service.stub(INyalaQueryExecutionService, new class extends mock<INyalaQueryExecutionService>() { }());
			service.stub(IClipboardService, new class extends mock<IClipboardService>() {
				override async writeText(value: string): Promise<void> { clipboard = value; }
			}());
		});
		const group = new class extends mock<IEditorGroup>() { override windowId = mainWindow.vscodeWindowId; }();
		const editor = store.add(services.createInstance(NyalaObjectEditor, group));
		const container = append(mainWindow.document.body, $('div'));
		store.add(toDisposable(() => container.remove()));
		editor.create(container);
		editor.layout(new Dimension(760, 540));
		const input = store.add(new NyalaObjectInput({ handle: HANDLE, name: 'books' }, 'Books'));
		await editor.setInput(input, undefined, {}, CancellationToken.None);
		await afterTreeUpdate();
		editor.revealColumn('code');
		assert.strictEqual(container.querySelector('tr[aria-current=true] td')?.textContent, 'code');
		assert.strictEqual(container.querySelector('script'), null);
		assert.ok(container.textContent?.includes('<script>text</script>'));
		assert.ok(container.textContent?.includes('About 24 rows'));
		const radio = container.querySelectorAll<HTMLElement>('.monaco-custom-radio .monaco-button');
		radio[1].click();
		assert.ok(container.textContent?.includes('REFERENCES authors (id)'));
		assert.ok(container.textContent?.includes('UNIQUE (id)'));
		radio[2].click();
		assert.strictEqual(container.querySelector('pre')?.textContent, connections.description.details?.ddl);
		container.querySelector<HTMLElement>('.nyala-object-content .monaco-button')!.click();
		assert.strictEqual(clipboard, connections.description.details?.ddl);
		assert.deepStrictEqual(connections.calls, ['describe:books']);
		connections.setRows([profileState('disconnected')]);
		assert.strictEqual(container.querySelector('pre'), null);
		assert.ok(container.textContent?.includes('original session'));
		editor.clearInput();
	});

	test('profile folders, bookmarks and lazy key details have separate stable tree identities', async () => {
		const connections = createPagedConnections();
		const profile = connections.rows[0].profile;
		connections.rows[0] = { ...connections.rows[0], profile: { ...profile, group: 'Publishing', favorites: [{ name: 'items', kind: 'table' }] } };
		connections.description = {
			columns: [{ ordinal: 0, name: 'book', nativeType: 'INT', nullable: false }],
			details: {
				constraints: [{ name: 'author', kind: 'foreign', definition: 'REFERENCES authors (id)' }],
				indexes: [{ name: 'by_id', unique: true, definition: 'UNIQUE (id)' }]
			}
		};
		const source = createDataSource(connections);
		const [folder] = await source.getChildren(connections);
		assert.strictEqual(folder.label, 'Publishing');
		const [row] = await source.getChildren(folder);
		assert.strictEqual(row.id, profile.profileId);
		const [bookmarks, tables] = await source.getChildren(row);
		const [favorite] = await source.getChildren(bookmarks);
		assert.strictEqual(favorite.objectName, 'items');
		connections.pages.push(tablePage(['items']));
		const [item] = await source.getChildren(tables);
		assert.notStrictEqual(favorite.id, item.id);
		const [column, constraints, indexes] = await source.getChildren(item);
		assert.strictEqual(column.label, 'book');
		assert.strictEqual((await source.getChildren(constraints))[0].label, 'author');
		assert.strictEqual((await source.getChildren(indexes))[0].label, 'by_id');
		await source.getChildren(item);
		assert.deepStrictEqual(connections.calls.filter(call => call.startsWith('describe:')), ['describe:items']);
	});

	test('filtering replaces one group page set, scopes its cursor and discards stale loads', async () => {
		const connections = createPagedConnections();
		const source = createDataSource(connections);
		const [profile] = await source.getChildren(connections);
		const [tables] = await source.getChildren(profile);
		const pending = new DeferredPromise<INyalaMetadataListObjectsResult>();
		connections.pages.push(pending.p, tablePage(['ab_1'], 'next'), tablePage(['ab_2']));
		const load = source.getChildren(tables);
		source.setFilter(tables, 'ab_');
		const [first, next] = await source.getChildren(tables);
		assert.strictEqual(first.label, 'ab_1');
		await source.loadMore(next);
		await pending.complete(tablePage(['old']));
		assert.deepStrictEqual(await load, []);
		assert.deepStrictEqual((await source.getChildren(tables)).map(item => item.label), ['ab_1', 'ab_2']);
		assert.ok(connections.calls.at(-1)?.endsWith(':next:ab_'));
		source.setFilter(tables, '');
		connections.pages.push(tablePage(['all']));
		assert.strictEqual((await source.getChildren(tables))[0].label, 'all');
	});

	test('a partial catalog pages each group independently and exposes the 1001st table on demand', async () => {
		const connections = createPagedConnections();
		const names = Array.from({ length: 1000 }, (_, i) => 'table_' + (i + 1));
		connections.pages.push(
			tablePage(names, 'tables_next'),
			{ objects: [{ kind: 'view', name: 'totals' }], hasMore: false, nextCursor: null },
			{ objects: [{ kind: 'index', name: 'by_name' }], hasMore: false, nextCursor: null },
			tablePage(['table_1001']),
		);
		const source = createDataSource(connections);
		const [profile] = await source.getChildren(connections);
		const [tables, views, indexes] = await source.getChildren(profile);
		assert.deepStrictEqual(connections.calls, [], 'opening the profile should not fetch any groups');

		const first = await source.getChildren(tables);
		const more = first[first.length - 1];
		assert.deepStrictEqual([first.length, more.kind, source.hasChildren(more)], [1001, NyalaConnectionNodeKind.LoadMore, false]);
		assert.deepStrictEqual(connections.calls, ['list:s_1:table:first']);
		assert.deepStrictEqual((await source.getChildren(views)).map(row => row.objectName), ['totals']);
		assert.deepStrictEqual((await source.getChildren(indexes)).map(row => row.objectName), ['by_name']);
		await source.loadMore(more);
		assert.deepStrictEqual((await source.getChildren(tables)).map(row => row.objectName), [...names, 'table_1001']);
		assert.deepStrictEqual(connections.calls, ['list:s_1:table:first', 'list:s_1:view:first', 'list:s_1:index:first', 'list:s_1:table:tables_next']);
	});

	test('PostgreSQL pages schemas and scopes same-named tables, cursors and column caches to their schema', async () => {
		const connections = store.add(new FakeConnectionService());
		connections.rows = [profileState('connected', { handle: HANDLE, profile: POSTGRES_PROFILE })];
		connections.catalogs.set('p_1', { tables: [], views: [], indexes: [], schemas: ['public'], schemaCursor: 'schemas_next' });
		connections.pages.push(
			{ objects: [{ kind: 'schema', name: 'a:b' }], hasMore: false, nextCursor: null },
			{ objects: [{ kind: 'table', name: 'items', schema: 'public' }], hasMore: true, nextCursor: 'next' },
			{ objects: [{ kind: 'table', name: 'items', schema: 'a:b' }], hasMore: false, nextCursor: null },
			{ objects: [{ kind: 'table', name: 'orders', schema: 'public' }], hasMore: false, nextCursor: null },
		);
		const source = createDataSource(connections);
		const [profile] = await source.getChildren(connections);
		assert.deepStrictEqual(labels([profile]), [{ label: POSTGRES_PROFILE.displayName, description: 'PostgreSQL · verify-full' }]);
		const [first, moreSchemas] = await source.getChildren(profile);
		assert.strictEqual(first.description, 'Filtered by permissions');
		assert.deepStrictEqual([first.label, moreSchemas.kind, connections.calls.length], ['public', NyalaConnectionNodeKind.LoadMore, 0]);
		await source.loadMore(moreSchemas);
		const [, second] = await source.getChildren(profile);
		const [tables] = await source.getChildren(first);
		const [otherTables] = await source.getChildren(second);
		const [items, moreTables] = await source.getChildren(tables);
		const [otherItems] = await source.getChildren(otherTables);
		assert.notStrictEqual(items.id, otherItems.id);
		await source.getChildren(items);
		await source.getChildren(otherItems);
		await source.loadMore(moreTables);
		assert.deepStrictEqual((await source.getChildren(tables)).map(row => [row.schema, row.objectName]), [['public', 'items'], ['public', 'orders']]);
		assert.deepStrictEqual(connections.calls, [
			'list:s_1:schema:schemas_next', 'list:s_1:table:first:public', 'list:s_1:table:first:a:b',
			'describe:public.items', 'describe:a:b.items', 'list:s_1:table:next:public'
		]);
	});

	test('a PostgreSQL role without visible schemas gets an explicit explanation', async () => {
		const connections = store.add(new FakeConnectionService());
		connections.rows = [profileState('connected', { handle: HANDLE, profile: POSTGRES_PROFILE })];
		connections.catalogs.set('p_1', { tables: [], views: [], indexes: [], schemas: [] });
		const source = createDataSource(connections);
		const [profile] = await source.getChildren(connections);
		const [hint] = await source.getChildren(profile);
		assert.strictEqual(hint.label, 'No schemas visible to this role');
		assert.strictEqual(source.hasChildren(hint), false);
	});

	test('MySQL shows database-scoped tables, views, indexes and columns with backtick-qualified SELECT', async () => {
		const connections = store.add(new FakeConnectionService());
		connections.canUseMySQL = true;
		connections.rows = [profileState('connected', { handle: HANDLE, profile: MYSQL_PROFILE })];
		connections.catalogs.set('p_1', { tables: [], views: [], indexes: [], schemas: ['inventory'] });
		connections.pages.push(
			{ objects: [{ kind: 'table', name: 'things', schema: 'inventory' }], hasMore: false, nextCursor: null },
			{ objects: [{ kind: 'view', name: 'current', schema: 'inventory' }], hasMore: false, nextCursor: null },
			{ objects: [{ kind: 'index', name: 'things.PRIMARY', schema: 'inventory' }], hasMore: false, nextCursor: null }
		);
		const source = createDataSource(connections);
		const [profile] = await source.getChildren(connections);
		assert.strictEqual(profile.description, 'MySQL · verify-full');
		const [database] = await source.getChildren(profile);
		assert.strictEqual(database.schema, 'inventory');
		const [tables, views, indexes] = await source.getChildren(database);
		const [table] = await source.getChildren(tables);
		const [view] = await source.getChildren(views);
		const [index] = await source.getChildren(indexes);
		assert.deepStrictEqual([table.label, view.label, index.label], ['things', 'current', 'things.PRIMARY']);
		assert.strictEqual(source.hasChildren(index), false);
		await source.getChildren(table);
		await source.getChildren(view);
		assert.deepStrictEqual(connections.calls, [
			'list:s_1:table:first:inventory', 'list:s_1:view:first:inventory', 'list:s_1:index:first:inventory',
			'describe:inventory.things', 'describe:inventory.current'
		]);
		assert.strictEqual(generateSelect('a`b', 's`chema', 'mysql'), 'SELECT * FROM `s``chema`.`a``b`;');
	});

	test('PostgreSQL qualifies generated queries and quotes both identifiers independently', () => {
		assert.strictEqual(generateSelect('a"b', 's.ch"ema'), 'SELECT * FROM "s.ch""ema"."a""b";');
		assert.strictEqual(generateSelect('main.a"b'), 'SELECT * FROM "main.a""b";');
	});

	test('concurrent expansions and repeated open events share each in-flight page', async () => {
		const connections = createPagedConnections();
		const first = new DeferredPromise<INyalaMetadataListObjectsResult>();
		const second = new DeferredPromise<INyalaMetadataListObjectsResult>();
		connections.pages.push(first.p, second.p);
		const source = createDataSource(connections);
		const [profile] = await source.getChildren(connections);
		const [tables] = await source.getChildren(profile);
		const expansions = Promise.all([source.getChildren(tables), source.getChildren(tables)]);
		await first.complete(tablePage(['one'], 'next'));
		const [[, more]] = await expansions;
		const opens = Promise.all([source.loadMore(more), source.loadMore(more)]);
		await second.complete(tablePage(['two']));
		await opens;
		assert.deepStrictEqual((await source.getChildren(tables)).map(row => row.objectName), ['one', 'two']);
		assert.deepStrictEqual(connections.calls, ['list:s_1:table:first', 'list:s_1:table:next']);
	});

	test('first and later page failures offer an explicit retry without losing loaded objects or advancing the cursor', async () => {
		const connections = createPagedConnections();
		connections.pages.push(new Error('offline'), tablePage(['one'], 'next'), new Error('offline'), tablePage(['two']));
		const source = createDataSource(connections);
		const [profile] = await source.getChildren(connections);
		const [tables] = await source.getChildren(profile);
		const [retryFirst] = await source.getChildren(tables);
		assert.strictEqual(retryFirst.kind, NyalaConnectionNodeKind.LoadMore);
		await source.loadMore(retryFirst);
		const [one, more] = await source.getChildren(tables);
		await source.loadMore(more);
		const [retained, retryNext] = await source.getChildren(tables);
		assert.deepStrictEqual([retained.id, retained.objectName, retryNext.kind], [one.id, 'one', NyalaConnectionNodeKind.LoadMore]);
		await source.loadMore(retryNext);
		assert.deepStrictEqual((await source.getChildren(tables)).map(row => row.objectName), ['one', 'two']);
		assert.deepStrictEqual(connections.calls, ['list:s_1:table:first', 'list:s_1:table:first', 'list:s_1:table:next', 'list:s_1:table:next']);
	});

	for (const change of ['refresh', 'reconnect']) {
		test(`a late page from before a ${change} cannot populate the new catalog`, async () => {
			const connections = createPagedConnections();
			const pending = new DeferredPromise<INyalaMetadataListObjectsResult>();
			connections.pages.push(tablePage(['old'], 'next'), pending.p, tablePage(['current']));
			const source = createDataSource(connections);
			const [profile] = await source.getChildren(connections);
			const [tables] = await source.getChildren(profile);
			const [, more] = await source.getChildren(tables);
			const loading = source.loadMore(more);
			assert.deepStrictEqual(connections.calls, ['list:s_1:table:first', 'list:s_1:table:next']);

			const handle = change === 'refresh' ? HANDLE : { ...HANDLE, sessionId: 's_2', sessionGeneration: 2 };
			connections.catalogs.set(handle.profileId, partialCatalog());
			connections.setRows([profileState('connected', { handle })]);
			const [refreshed] = await source.getChildren(profile);
			assert.deepStrictEqual((await source.getChildren(refreshed)).map(row => row.objectName), ['current']);
			await pending.complete(tablePage(['stale']));
			await loading;
			assert.deepStrictEqual((await source.getChildren(refreshed)).map(row => row.objectName), ['current']);
			assert.deepStrictEqual(connections.calls, ['list:s_1:table:first', 'list:s_1:table:next', `list:${handle.sessionId}:table:first`]);
		});
	}

	test('a connection that is still opening shows its progress instead of a usable session', async () => {
		const connections = new FakeConnectionService();
		connections.rows = [profileState('connecting')];
		const dataSource = createDataSource(connections);
		const [profile] = await dataSource.getChildren(connections);

		assert.deepStrictEqual(labels(await dataSource.getChildren(profile)), [{ label: 'Connecting...', description: '/tmp/demo.sqlite' }]);
	});

	test('a failed connection shows the runtime\'s safe detail, never [object Object]', async () => {
		const connections = new FakeConnectionService();
		connections.rows = [profileState('error', {
			error: { code: -32602, message: 'Invalid database', data: { kind: 'INVALID_PARAMS', retryable: false, safeDetail: 'file is not a SQLite database' } },
		})];
		const dataSource = createDataSource(connections);
		const [profile] = await dataSource.getChildren(connections);

		assert.deepStrictEqual(labels(await dataSource.getChildren(profile)), [{ label: 'Connection failed', description: 'file is not a SQLite database' }]);
	});

	test('a connection the runtime restart voided is shown as lost, not as connected', async () => {
		const connections = new FakeConnectionService();
		connections.rows = [profileState('lost', { error: { message: 'The runtime restarted. Reconnect to continue.' } })];
		const dataSource = createDataSource(connections);
		const [profile] = await dataSource.getChildren(connections);

		assert.deepStrictEqual(labels(await dataSource.getChildren(profile)), [{ label: 'Connection lost', description: 'The runtime restarted. Reconnect to continue.' }]);
	});

	test('a describe failure becomes a visible row instead of a broken twistie', async () => {
		const connections = new FakeConnectionService();
		connections.rows = [profileState('connected', { handle: HANDLE })];
		connections.catalogs.set('p_1', { tables: ['customers'], views: [], indexes: [] });
		connections.describeFailure = 'the runtime restarted; this connection must be opened again.';
		const dataSource = createDataSource(connections);

		const [profile] = await dataSource.getChildren(connections);
		const [tables] = await dataSource.getChildren(profile);
		const [customers] = await dataSource.getChildren(tables);
		const expected = [{ label: 'Could not load columns', description: 'the runtime restarted; this connection must be opened again.' }];

		assert.deepStrictEqual(labels(await dataSource.getChildren(customers)), expected);
		// The failure is remembered, so a re-expansion does not keep asking a runtime that went away.
		assert.deepStrictEqual(labels(await dataSource.getChildren(customers)), expected);
		assert.deepStrictEqual(connections.calls, ['describe:customers']);
	});

	//#endregion

	//#region Connections view

	test('the Connections view is wired through DI, asks the runtime where it is and shows the empty state', async () => {
		const connections = new FakeConnectionService();
		const { container } = renderConnectionsView(createWindowServices(connections));
		await whenRows(container, 0);

		assert.deepStrictEqual(connections.calls, ['refreshRuntime'], 'the first paint asks for the runtime state');
		const empty = container.querySelector('.nyala-connections-empty');
		assert.strictEqual(empty?.textContent, EMPTY_VIEW_MESSAGE);
		assert.strictEqual((empty as HTMLElement).style.display, '', 'the empty state is visible when there are no profiles');
	});

	test('a profile becomes a row and hides the empty state as soon as the service reports it', async () => {
		const connections = new FakeConnectionService();
		const { container } = renderConnectionsView(createWindowServices(connections));
		await whenRows(container, 0);

		connections.setRows([profileState('disconnected')]);
		await whenRows(container, 1);

		assert.deepStrictEqual(renderedRows(container), [{ name: 'demo.sqlite', description: '/tmp/demo.sqlite' }]);
		assert.strictEqual((container.querySelector('.nyala-connections-empty') as HTMLElement).style.display, 'none', 'the empty state hides once a profile exists');
	});

	test('the connection menu follows session state without acting on right-click', () => {
		const connections = new FakeConnectionService();
		const window = createWindowServices(connections);
		const row = { kind: NyalaConnectionNodeKind.Profile, id: 'p_1', profileId: 'p_1', label: 'demo.sqlite' };
		const actionIds = (state: INyalaConnectionState) => {
			connections.rows = [state];
			return window.invokeFunction(connectionMenuActions, row).map(action => action.id);
		};
		const offline = actionIds(profileState('disconnected'));
		assert.ok(offline.includes('nyala.connection.connect') && !offline.includes('nyala.connection.disconnect'));
		const busy = actionIds(profileState('connecting'));
		assert.ok(!busy.includes('nyala.connection.connect') && !busy.includes('nyala.connection.disconnect') && !busy.includes('nyala.menu.newQuery'));
		const online = actionIds(profileState('connected', { handle: HANDLE }));
		assert.ok(online.includes('nyala.connection.disconnect') && !online.includes('nyala.connection.connect'));
		assert.ok(online.includes('nyala.menu.newQuery'));
		assert.deepStrictEqual(connections.calls, []);
	});

	test('adding PostgreSQL requires connector support and PostgreSQL profiles never offer a file path', () => {
		const connections = store.add(new FakeConnectionService());
		const services = createWindowServices(connections);
		const canAdd = () => services.invokeFunction(connectionMenuActions, null).some(action => action.id === NYALA_ADD_POSTGRESQL_CONNECTION_COMMAND_ID && action.enabled);
		assert.ok(CommandsRegistry.getCommand(NYALA_ADD_POSTGRESQL_CONNECTION_COMMAND_ID));
		assert.strictEqual(canAdd(), false);
		connections.canUsePostgreSQL = true;
		assert.strictEqual(canAdd(), true);
		connections.rows = [profileState('disconnected', { profile: POSTGRES_PROFILE })];
		const actions = services.invokeFunction(connectionMenuActions, { kind: NyalaConnectionNodeKind.Profile, id: 'p_1', profileId: 'p_1', label: POSTGRES_PROFILE.displayName });
		assert.ok(!actions.some(action => action.id === 'nyala.menu.copyPath'));
	});

	test('only tables and views offer SELECT and name copying preserves the original identifier', async () => {
		const connections = new FakeConnectionService();
		connections.rows = [profileState('connected', { handle: HANDLE })];
		let copied = '';
		const services = createWindowServices(connections, service => service.stub(IClipboardService, new class extends mock<IClipboardService>() {
			override async writeText(text: string): Promise<void> { copied = text; }
		}()));
		const row = { id: 'p_1:object', profileId: 'p_1', label: 'a"b', objectName: 'a"b', kind: NyalaConnectionNodeKind.Object };
		for (const group of ['tables', 'views', 'indexes'] as const) {
			const actions = services.invokeFunction(connectionMenuActions, { ...row, group });
			assert.strictEqual(actions.some(item => item.id === 'nyala.menu.select'), group !== 'indexes');
			assert.strictEqual(actions.some(item => item.id === 'nyala.menu.count'), group !== 'indexes');
			assert.ok(!actions.some(item => item.id === 'nyala.connection.disconnect'));
			await actions.find(item => item.id === 'nyala.menu.refresh')!.run();
		}
		const column = services.invokeFunction(connectionMenuActions, { ...row, kind: NyalaConnectionNodeKind.Column });
		await column.find(item => item.id === 'nyala.menu.copyName')!.run();
		assert.strictEqual(copied, row.label);
		assert.deepStrictEqual(connections.calls, ['refresh:p_1', 'refresh:p_1', 'refresh:p_1']);
	});

	test('opening a profile row connects it, and opening a connected profile disconnects it', async () => {
		const connections = new FakeConnectionService();
		connections.rows = [profileState('disconnected')];
		const { view, container } = renderConnectionsView(createWindowServices(connections));
		await whenRows(container, 1);
		const profileRow: INyalaConnectionNode = { kind: NyalaConnectionNodeKind.Profile, id: 'p_1', label: 'demo.sqlite', profileId: 'p_1' };

		await view.onDidOpenForTest(profileRow);
		assert.deepStrictEqual(connections.calls, ['refreshRuntime', 'connect:p_1']);

		connections.rows = [profileState('connected', { handle: HANDLE })];
		await view.onDidOpenForTest(profileRow);
		assert.deepStrictEqual(connections.calls, ['refreshRuntime', 'connect:p_1', 'disconnect:p_1']);
	});

	test('opening the last row in a partial group appends the next page in the live tree', async () => {
		const connections = createPagedConnections();
		connections.pages.push(tablePage(['one'], 'next'), tablePage(['two', 'three']));
		const { container } = renderConnectionsView(createWindowServices(connections));
		await whenRows(container, 1);
		for (const [index, count] of [[0, 4], [1, 6]]) {
			container.querySelectorAll<HTMLElement>('.monaco-list-row .monaco-tl-twistie')[index].click();
			await whenRows(container, count);
		}
		container.querySelectorAll<HTMLElement>('.monaco-list-row .label-name')[3].click();
		await whenRows(container, 7);
		assert.deepStrictEqual(renderedRows(container).map(row => row.name), ['demo.sqlite', 'Tables', 'one', 'two', 'three', 'Views', 'Indexes']);
		assert.deepStrictEqual(connections.calls, ['refreshRuntime', 'list:s_1:table:first', 'list:s_1:table:next']);
	});

	async function openPagedTree(connections: FakeConnectionService, selection = 'one') {
		const storage = store.add(new InMemoryStorageService());
		storage.store('nyala.connections.tree.v1', {
			expanded: ['p_1', 'p_1:tables'], selection: 'p_1:tables:' + selection,
		}, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		const lists = store.add(new ListService());
		const { container } = renderConnectionsView(createWindowServices(connections, services => {
			services.stub(IStorageService, storage);
			services.stub(IListService, lists);
		}));
		await whenRows(container, 6);
		await afterTreeUpdate();
		container.querySelector<HTMLElement>('.monaco-list')?.focus();
		const tree = lists.lastFocusedList;
		assert.ok(tree instanceof WorkbenchAsyncDataTree);
		return {
			tree,
			focused: () => container.querySelector('.monaco-list-row.focused .label-name')?.textContent,
			openMore: () => {
				tree.focusLast();
				tree.focusPrevious(2); // The action row precedes Views and Indexes.
				tree.setSelection(tree.getFocus(), getSelectionKeyboardEvent());
			}
		};
	}

	test('keyboard paging focuses the first appended object even when another action row survives', async () => {
		const connections = createPagedConnections();
		connections.pages.push(tablePage(['one'], 'second'), tablePage(['two', 'three'], 'third'), tablePage(['four', 'five']));
		const { openMore, focused } = await openPagedTree(connections);
		openMore();
		await afterTreeUpdate();
		assert.strictEqual(focused(), 'two');
		openMore();
		await afterTreeUpdate();
		assert.strictEqual(focused(), 'four');
	});

	test('a saved selection on a later page survives retries and intermediate pages', async () => {
		const connections = createPagedConnections();
		connections.pages.push(tablePage(['one'], 'second'), new Error('offline'), tablePage(['two'], 'third'), tablePage(['three', 'four']));
		const { openMore, focused } = await openPagedTree(connections, 'four');
		openMore();
		await afterTreeUpdate();
		assert.strictEqual(focused(), 'Retry Loading Objects');
		openMore();
		await afterTreeUpdate();
		assert.strictEqual(focused(), 'two');
		openMore();
		await afterTreeUpdate();
		assert.strictEqual(focused(), 'four');
	});

	test('finishing a page does not move focus back from another row', async () => {
		const connections = createPagedConnections();
		const page = new DeferredPromise<INyalaMetadataListObjectsResult>();
		connections.pages.push(tablePage(['one'], 'next'), page.p);
		const { tree, openMore, focused } = await openPagedTree(connections);
		openMore();
		tree.focusLast();
		await page.complete(tablePage(['two']));
		await afterTreeUpdate();
		assert.strictEqual(focused(), 'Indexes');
	});

	test('disposing the view stops it listening to the connection service', async () => {
		const connections = new FakeConnectionService();
		const { view, container } = renderConnectionsView(createWindowServices(connections));
		await whenRows(container, 0);
		const empty = container.querySelector('.nyala-connections-empty') as HTMLElement;

		view.dispose();
		connections.setRows([profileState('disconnected')]);
		await new Promise(resolve => setTimeout(resolve, 20));

		assert.strictEqual(empty.style.display, '', 'a change after dispose does not reach the disposed view');
	});

	test('restores the tree only after manual reconnect and only describes expanded tables', async () => {
		const storage = store.add(new InMemoryStorageService());
		const connections = store.add(new FakeConnectionService());
		const services = createWindowServices(connections, service => service.stub(IStorageService, storage));
		const connected = profileState('connected', { handle: HANDLE });
		connections.rows = [connected];
		connections.catalogs.set('p_1', { tables: ['customers', 'unopened'], views: ['recent'], indexes: [] });
		const first = renderConnectionsView(services);
		await whenRows(first.container, 1);
		for (const [index, count] of [[0, 4], [1, 6], [2, 7]]) {
			first.container.querySelectorAll<HTMLElement>('.monaco-list-row .monaco-tl-twistie')[index].click();
			await whenRows(first.container, count);
		}
		first.container.querySelectorAll<HTMLElement>('.monaco-list-row .label-name')[3].click();
		assert.strictEqual(first.container.querySelector('.monaco-list-row.selected .label-name')?.textContent, 'id');
		await storage.flush();
		const raw = storage.get('nyala.connections.tree.v1', StorageScope.WORKSPACE);
		assert.ok(raw);
		assert.ok(!raw.includes('/tmp/') && !raw.includes('s_1') && !raw.includes('unopened'));
		assert.strictEqual(storage.get('nyala.connections.tree.v1', StorageScope.PROFILE), undefined);
		first.view.dispose();

		connections.calls.length = 0;
		connections.rows = [profileState('disconnected')];
		const second = renderConnectionsView(services);
		await whenRows(second.container, 2);
		assert.deepStrictEqual(renderedRows(second.container).map(row => row.name), ['demo.sqlite', 'Not connected']);
		assert.deepStrictEqual(connections.calls, ['refreshRuntime']);
		await storage.flush();
		connections.setRows([profileState('connecting')]);
		connections.setRows([connected]);
		await whenRows(second.container, 7);
		await afterTreeUpdate();
		assert.strictEqual(second.container.querySelector('.monaco-list-row.selected .label-name')?.textContent, 'id');
		assert.deepStrictEqual(connections.calls, ['refreshRuntime', 'describe:customers']);
	});

	test('a collapsed group stays closed without fetching its previously expanded table', async () => {
		const storage = store.add(new InMemoryStorageService());
		const key = 'nyala.connections.tree.v1';
		storage.store(key, { expanded: ['p_1', 'p_1:tables', 'p_1:tables:customers'] }, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		const connections = store.add(new FakeConnectionService());
		connections.rows = [profileState('connected', { handle: HANDLE })];
		connections.catalogs.set('p_1', { tables: ['customers'], views: [], indexes: [] });
		const services = createWindowServices(connections, service => service.stub(IStorageService, storage));
		const first = renderConnectionsView(services);
		await afterTreeUpdate();
		assert.strictEqual(renderedRows(first.container).length, 6);
		first.container.querySelectorAll<HTMLElement>('.monaco-list-row .monaco-tl-twistie')[1].click();
		await afterTreeUpdate();
		assert.strictEqual(renderedRows(first.container).length, 4);
		first.view.dispose();
		connections.calls.length = 0;
		const second = renderConnectionsView(services);
		await afterTreeUpdate();
		assert.strictEqual(renderedRows(second.container).length, 4);
		assert.deepStrictEqual(connections.calls, ['refreshRuntime']);
		second.container.querySelectorAll<HTMLElement>('.monaco-list-row .monaco-tl-twistie')[1].click();
		await afterTreeUpdate();
		assert.strictEqual(renderedRows(second.container).length, 6);
		assert.deepStrictEqual(connections.calls, ['refreshRuntime', 'describe:customers']);
	});

	test('object and column identities survive ordinal changes and cannot overlap', async () => {
		const connections = store.add(new FakeConnectionService());
		connections.rows = [profileState('connected', { handle: HANDLE })];
		connections.catalogs.set('p_1', { tables: ['accounts', 'accounts:0'], views: [], indexes: [] });
		const source = createDataSource(connections);
		const [profile] = await source.getChildren(connections);
		const [tables] = await source.getChildren(profile);
		const [accounts, other] = await source.getChildren(tables);
		const [id] = await source.getChildren(accounts);
		assert.notStrictEqual(id.id, other.id);
		connections.describe = async () => ({ columns: [{ ordinal: 4, name: 'id', nativeType: 'INTEGER', nullable: false }] });
		connections.catalogs.set('p_1', { tables: ['accounts', 'accounts:0'], views: [], indexes: [] });
		assert.strictEqual((await source.getChildren(accounts))[0].id, id.id);
	});

	test('anchors a long tree to the same row after reconnect, even when new tables sort first', async () => {
		const storage: IStorageService = store.add(new InMemoryStorageService());
		const key = 'nyala.connections.tree.v1';
		const scroll = { id: 'p_1:tables:table_42', offset: 7 };
		storage.store(key, { expanded: ['p_1', 'p_1:tables'], selection: 'p_1:tables:table_45', scroll }, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		const connections = store.add(new FakeConnectionService());
		connections.rows = [profileState('disconnected')];
		const services = createWindowServices(connections, service => service.stub(IStorageService, storage));
		const { container } = renderConnectionsView(services);
		await whenRows(container, 2);
		await storage.flush();
		assert.deepStrictEqual(storage.getObject<{ scroll: unknown }>(key, StorageScope.WORKSPACE)?.scroll, scroll);
		const tables = Array.from({ length: 80 }, (_, i) => 'table_' + i);
		connections.catalogs.set('p_1', { tables, views: [], indexes: [] });
		connections.setRows([profileState('connected', { handle: HANDLE })]);
		await afterTreeUpdate();
		assert.strictEqual(container.querySelector('.monaco-list-row.selected .label-name')?.textContent, 'table_45');
		connections.catalogs.set('p_1', { tables: ['added', ...tables], views: [], indexes: [] });
		connections.changes.fire();
		await afterTreeUpdate();
		await storage.flush();
		assert.deepStrictEqual(storage.getObject<{ scroll: unknown }>(key, StorageScope.WORKSPACE)?.scroll, scroll);
		assert.deepStrictEqual(connections.calls, ['refreshRuntime']);
	});

	test('refreshing a different profile reuses columns, and a deleted table is forgotten', async () => {
		const storage = store.add(new InMemoryStorageService());
		const key = 'nyala.connections.tree.v1';
		storage.store(key, { expanded: ['p_1', 'p_1:tables', 'p_1:tables:customers'], selection: 'p_1:tables:customers:id' }, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		const connections = store.add(new FakeConnectionService());
		const connected = profileState('connected', { handle: HANDLE });
		connections.rows = [connected];
		connections.catalogs.set('p_1', { tables: ['customers'], views: [], indexes: [] });
		const { container } = renderConnectionsView(createWindowServices(connections, service => service.stub(IStorageService, storage)));
		await whenRows(container, 6);
		const other = profileState('disconnected', { profile: { ...connected.profile, profileId: 'p_2' } });
		connections.setRows([connected, other]);
		await whenRows(container, 7);
		assert.deepStrictEqual(connections.calls, ['refreshRuntime', 'describe:customers']);
		connections.catalogs.set('p_1', { tables: [], views: [], indexes: [] });
		connections.changes.fire();
		await whenRows(container, 5);
		await afterTreeUpdate();
		await storage.flush();
		assert.ok(!storage.get(key, StorageScope.WORKSPACE)?.includes('customers'));
	});

	test('reloading the window disposes the tree and the next window builds a fresh one', async () => {
		const connections = new FakeConnectionService();
		connections.rows = [profileState('disconnected')];
		const lifecycle = store.add(new TestReloadLifecycleService());
		const instantiationService = createWindowServices(connections, service => service.stub(ILifecycleService, lifecycle));

		const first = renderConnectionsView(instantiationService);
		await whenRows(first.container, 1);
		const callsBefore = connections.calls.length;

		lifecycle.reload();
		first.view.dispose();

		const second = renderConnectionsView(instantiationService);
		await whenRows(second.container, 1);

		assert.deepStrictEqual({
			firstRowsAfterDispose: renderedRows(first.container),
			secondRows: renderedRows(second.container),
			askedAgain: connections.calls.slice(callsBefore),
		}, {
			firstRowsAfterDispose: [],
			secondRows: [{ name: 'demo.sqlite', description: '/tmp/demo.sqlite' }],
			askedAgain: ['refreshRuntime'],
		}, 'the reloaded window rebuilds the tree and asks for the runtime state again');
	});

	//#endregion
});
