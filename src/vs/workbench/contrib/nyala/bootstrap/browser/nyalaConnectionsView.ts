/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener, append, $, EventType, getWindow } from '../../../../../base/browser/dom.js';
import { StandardMouseEvent } from '../../../../../base/browser/mouseEvent.js';
import { ITreeContextMenuEvent } from '../../../../../base/browser/ui/tree/tree.js';
import { hasKey } from '../../../../../base/common/types.js';
import { connectionMenuActions } from './nyalaConnectionMenu.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../../platform/keybinding/common/keybinding.js';
import { IOpenerService } from '../../../../../platform/opener/common/opener.js';
import { IStorageService } from '../../../../../platform/storage/common/storage.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { IThemeService } from '../../../../../platform/theme/common/themeService.js';
import { IHoverService } from '../../../../../platform/hover/browser/hover.js';
import { localize, localize2 } from '../../../../../nls.js';
import { IViewDescriptorService } from '../../../../common/views.js';
import { ViewPane } from '../../../../browser/parts/views/viewPane.js';
import { IViewletViewOptions } from '../../../../browser/parts/views/viewsViewlet.js';
import { WorkbenchAsyncDataTree } from '../../../../../platform/list/browser/listService.js';
import { NYALA_OPEN_DATABASE_OBJECT } from '../../connections/common/nyalaCatalog.js';
import { filterError } from '../../connections/browser/nyalaFindObjects.js';
import { INyalaConnectionService } from '../../connections/common/nyalaConnectionService.js';
import { NyalaConnectionsTreeState } from '../../connections/browser/nyalaConnectionsTreeState.js';
import { INyalaConnectionNode, locationForRow, NyalaConnectionDelegate, NyalaConnectionIdentityProvider, NyalaConnectionNodeKind, NyalaConnectionRenderer, NyalaConnectionsDataSource } from '../../connections/browser/nyalaConnectionsTree.js';

export const NYALA_CONNECTIONS_VIEW_ID = 'nyala.connections';

export class NyalaConnectionsView extends ViewPane {
	static readonly ID = NYALA_CONNECTIONS_VIEW_ID;
	static readonly NAME = localize2('nyala.connections.name', 'Connections');

	private tree: WorkbenchAsyncDataTree<INyalaConnectionService, INyalaConnectionNode> | undefined;
	private readonly dataSource = new NyalaConnectionsDataSource();
	private readonly treeState: NyalaConnectionsTreeState;

	constructor(
		options: IViewletViewOptions,
		@IThemeService themeService: IThemeService,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IHoverService hoverService: IHoverService,
		@INyalaConnectionService private readonly connectionService: INyalaConnectionService,
		@IStorageService storageService: IStorageService,
		@ICommandService private readonly commandService: ICommandService,
		@IQuickInputService private readonly quickInputService: IQuickInputService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
		this.treeState = this._register(new NyalaConnectionsTreeState(storageService));
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);

		const empty = append(container, $('p.nyala-connections-empty'));
		empty.textContent = localize('nyala.connections.empty', 'No connections yet. Right-click here to add a database connection.');

		this.tree = this._register(this.instantiationService.createInstance(
			WorkbenchAsyncDataTree<INyalaConnectionService, INyalaConnectionNode>,
			'nyalaConnections',
			container,
			new NyalaConnectionDelegate(),
			[new NyalaConnectionRenderer()],
			this.dataSource,
			{
				indent: 8,
				horizontalScrolling: false,
				multipleSelectionSupport: false,
				accessibilityProvider: {
					getAriaLabel: element => element.kind === NyalaConnectionNodeKind.Profile ? localize('nyala.connections.aria.profile', 'Connection {0}', element.label) : element.label,
					getWidgetAriaLabel: () => localize('nyala.connections.aria.widget', 'Nyala connections'),
				},
				keyboardNavigationLabelProvider: { getKeyboardNavigationLabel: row => row.label },
				identityProvider: new NyalaConnectionIdentityProvider(),
				collapseByDefault: row => !this.treeState.isExpanded(row),
				expandOnlyOnTwistieClick: row => row.kind === NyalaConnectionNodeKind.Object || (row.kind === NyalaConnectionNodeKind.Profile && this.treeState.isExpanded(row)) ||
					this.configurationService.getValue('workbench.tree.expandMode') === 'doubleClick',
				openOnSingleClick: true,
			},
		));
		this._register(this.tree.onContextMenu(event => {
			event.browserEvent.preventDefault();
			event.browserEvent.stopPropagation();
			if (event.element) {
				this.tree?.setFocus([event.element]);
				this.tree?.setSelection([event.element]);
			}
			this.showConnectionMenu(event.element, event.anchor);
		}));
		// The empty-state message and the space around the tree are outside its list.
		this._register(addDisposableListener(container, EventType.CONTEXT_MENU, event => {
			event.preventDefault();
			event.stopPropagation();
			this.showConnectionMenu(null, new StandardMouseEvent(getWindow(container), event));
		}));
		this.dataSource.attach(this.connectionService);
		this.treeState.track(this.tree);
		void this.refreshTree();
		this._register(this.connectionService.onDidChangeConnections(() => {
			void this.refreshTree();
			this.updateEmptyState(empty);
		}));
		this._register(this.connectionService.onDidChangeRuntime(() => {
			void this.refreshTree();
		}));
		this._register(this.tree.onDidOpen(event => {
			const location = event.element && event.editorOptions.pinned && locationForRow(this.connectionService, event.element);
			if (location) {
				void this.commandService.executeCommand(NYALA_OPEN_DATABASE_OBJECT, location);
				return;
			}
			void this.onDidOpen(event.element);
		}));

		// The first paint asks the main process where its runtime is, so a failed or restarted
		// runtime is visible without the user touching anything.
		void this.connectionService.refreshRuntime();
		this.updateEmptyState(empty);
	}

	/**
	 * A profile row connects when it has no session, and disconnects when it has one; expanding a
	 * profile or table is left to the tree, which uses the same commands through the service.
	 */
	protected async onDidOpen(element: INyalaConnectionNode | undefined): Promise<void> {
		if (element?.kind === NyalaConnectionNodeKind.LoadMore) {
			await this.loadMore(element);
			return;
		}
		if (!element || element.kind !== NyalaConnectionNodeKind.Profile || !element.profileId) {
			return;
		}
		const state = this.connectionService.connections.find(candidate => candidate.profile.profileId === element.profileId);
		if (!state) {
			return;
		}
		if (state.status === 'connected') {
			await this.connectionService.disconnect(element.profileId);
		} else if (state.status !== 'connecting' && state.status !== 'testing') {
			await this.connectionService.connect(element.profileId);
		}
	}

	override focus(): void {
		super.focus();
		this.tree?.domFocus();
	}

	private async loadMore(row: INyalaConnectionNode): Promise<void> {
		const tree = this.tree;
		if (!tree?.hasNode(row)) {
			return;
		}
		const parent = tree.getParentElement(row);
		const firstNewIndex = tree.getNode(parent).children.length - 1;
		const loading = this.dataSource.loadMore(row);
		tree.rerender(row);
		await loading;
		if (this.tree !== tree || !tree.hasNode(row) || !tree.hasNode(parent)) {
			return;
		}
		const focused = tree.getFocus()[0] === row;
		await tree.updateChildren(parent, false);
		if (this.tree !== tree || !tree.hasNode(parent)) {
			return;
		}
		// A further page or a retry reuses the action's identity. Respect focus
		// changes made while fetching the page or restoring expanded children.
		const current = tree.getFocus()[0];
		if (!focused || (current && current.id !== row.id)) {
			return;
		}
		const next = tree.getNode(parent).children[firstNewIndex]?.element;
		if (next && hasKey(next, { kind: true }) && (next.kind === NyalaConnectionNodeKind.Object || next.kind === NyalaConnectionNodeKind.Schema)) {
			this.treeState.restore(tree, next);
		}
	}

	private async filterObjects(row: INyalaConnectionNode): Promise<void> {
		const tree = this.tree;
		if (!tree?.hasNode(row) || !row.profileId) {
			return;
		}
		const catalog = this.connectionService.catalog(row.profileId);
		const value = await this.quickInputService.input({
			title: localize('nyala.connections.filterTitle', "Filter {0}", row.label),
			prompt: localize('nyala.connections.filterPrompt', "Filter by part of an object name. Leave blank to clear the filter."),
			value: this.dataSource.getFilter(row) ?? '',
			validateInput: async value => filterError(value),
		});
		if (value === undefined || this.tree !== tree || !tree.hasNode(row) || !catalog || catalog !== this.connectionService.catalog(row.profileId)) {
			return;
		}
		this.dataSource.setFilter(row, value);
		tree.rerender(row);
		await tree.updateChildren(row);
		if (this.tree === tree && tree.hasNode(row)) {
			await tree.expand(row);
		}
	}

	private showConnectionMenu(row: INyalaConnectionNode | null, anchor: ITreeContextMenuEvent<INyalaConnectionNode>['anchor']): void {
		this.contextMenuService.showContextMenu({
			getAnchor: () => anchor,
			getActions: () => this.instantiationService.invokeFunction(connectionMenuActions, row, row ? () => this.filterObjects(row) : undefined),
			onHide: cancelled => {
				if (cancelled) {
					this.tree?.domFocus();
				}
			}
		});
	}

	/** Re-reads the rows; the input object keeps its identity, so this is a model refresh. */
	private async refreshTree(): Promise<void> {
		const tree = this.tree;
		if (!tree) {
			return;
		}
		if (tree.getInput()) {
			this.treeState.beforeRefresh(tree);
			await tree.updateChildren();
		} else {
			await tree.setInput(this.connectionService);
		}
		if (this.tree === tree) {
			this.treeState.restore(tree);
		}
	}

	private updateEmptyState(empty: HTMLElement): void {
		empty.style.display = this.connectionService.connections.length === 0 ? '' : 'none';
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.tree?.layout(height, width);
	}

	override dispose(): void {
		if (this.tree) {
			this.treeState.save(this.tree);
		}
		this.tree = undefined;
		super.dispose();
	}
}
