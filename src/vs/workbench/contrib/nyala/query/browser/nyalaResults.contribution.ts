/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The native Workbench Panel entry for N-204. It is registered like the built-in Panel views and
// contains no second tab system. The view reads the window-level result model.

import { Codicon } from '../../../../../base/common/codicons.js';
import { KeyCode, KeyMod } from '../../../../../base/common/keyCodes.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize, localize2 } from '../../../../../nls.js';
import { Action2, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { InstantiationType, registerSingleton } from '../../../../../platform/instantiation/common/extensions.js';
import { SyncDescriptor } from '../../../../../platform/instantiation/common/descriptors.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { registerIcon } from '../../../../../platform/theme/common/iconRegistry.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../../common/contributions.js';
import { ViewContainerLocation, Extensions as ViewExtensions, IViewContainersRegistry, IViewsRegistry } from '../../../../common/views.js';
import { ViewPaneContainer } from '../../../../browser/parts/views/viewPaneContainer.js';
import { OUTPUT_VIEW_ID } from '../../../../services/output/common/output.js';
import { IPinnedViewContainerState } from '../../../../services/panecomposite/browser/panecomposite.js';
import { TUNNEL_VIEW_CONTAINER_ID } from '../../../../services/remote/common/remoteExplorerService.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { DEBUG_PANEL_ID } from '../../../debug/common/debug.js';
import { Markers } from '../../../markers/common/markers.js';
import { TERMINAL_VIEW_ID } from '../../../terminal/common/terminal.js';
import { Testing } from '../../../testing/common/constants.js';
import { isNyalaPreviewQuery } from '../../connections/common/nyalaCatalog.js';
import { INyalaQueryExecutionService } from '../common/nyalaQueryExecutionService.js';
import { INyalaQueryResultsService, NyalaQueryResultsService } from '../common/nyalaQueryResultsService.js';
import { INyalaResultExportService, NyalaResultExportService } from '../common/nyalaResultExport.js';
import { NyalaResultsView, NYALA_RESULTS_VIEW_ID } from './nyalaResultsView.js';

export const NYALA_RESULTS_CONTAINER_ID = 'nyala.results.container';

registerSingleton(INyalaQueryResultsService, NyalaQueryResultsService, InstantiationType.Delayed);

registerSingleton(INyalaResultExportService, NyalaResultExportService, InstantiationType.Delayed);

for (const format of ['csv', 'json'] as const) {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id: 'nyala.results.export.' + format,
				title: format === 'csv' ? localize2('nyala.export.csv', 'Nyala: Export Result as CSV') : localize2('nyala.export.json', 'Nyala: Export Result as JSON'),
				f1: true,
			});
		}

		override run(accessor: ServicesAccessor): Promise<void> {
			return accessor.get(INyalaResultExportService).save(format);
		}
	});
}

const resultsIcon = registerIcon('nyala-results-view-icon', Codicon.table, localize('nyala.results.icon', 'Nyala results view icon'));

const container = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry).registerViewContainer({
	id: NYALA_RESULTS_CONTAINER_ID,
	title: localize2('nyala.results.container', 'SQL Results'),
	icon: resultsIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [NYALA_RESULTS_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: NYALA_RESULTS_CONTAINER_ID,
	order: -1,
}, ViewContainerLocation.Panel, { doNotRegisterOpenCommand: true, isDefault: true });

Registry.as<IViewsRegistry>(ViewExtensions.ViewsRegistry).registerViews([{
	id: NYALA_RESULTS_VIEW_ID,
	name: localize2('nyala.results.name', 'Results'),
	containerIcon: resultsIcon,
	ctorDescriptor: new SyncDescriptor(NyalaResultsView),
	canToggleVisibility: true,
	canMoveView: true,
	openCommandActionDescriptor: {
		id: 'nyala.results.focus',
		title: localize2('nyala.results.focus', 'Nyala: Focus Results'),
		keybindings: { primary: KeyMod.CtrlCmd | KeyMod.Alt | KeyMod.Shift | KeyCode.KeyR },
	},
}], container);

/** Seed the native panel before it renders. Workspace overrides and subsequent user choices take precedence. */
export class NyalaPanelDefaultsContribution implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.nyalaPanelDefaults';

	constructor(@IStorageService storage: IStorageService) {
		const migrationKey = 'nyala.panel.defaults.v1';
		if (storage.getBoolean(migrationKey, StorageScope.PROFILE)) {
			return;
		}

		const key = 'workbench.panel.pinnedPanels';
		const saved = storage.getObject<IPinnedViewContainerState[]>(key, StorageScope.PROFILE, []);
		const previous = [Markers.MARKERS_CONTAINER_ID, OUTPUT_VIEW_ID, DEBUG_PANEL_ID, TERMINAL_VIEW_ID, NYALA_RESULTS_CONTAINER_ID, TUNNEL_VIEW_CONTAINER_ID];
		const known = saved.filter(panel => previous.includes(panel.id));
		storage.store(migrationKey, true, StorageScope.PROFILE, StorageTarget.USER);
		if (saved.length && (known.length !== previous.length || known.some((panel, index) => !panel.pinned || panel.id !== previous[index]))) {
			return;
		}

		// Contextual built-ins can still open on demand. Never unpin a third-party panel.
		const builtins = new Set([...previous, Testing.ResultsPanelId, 'workbench.panel.sessionPortsContainer', 'refactorPreview']);
		const panels = saved.length ? saved : [...builtins].map((id, order) => ({ id, order, pinned: false, visible: false }));
		const pins = [
			{ id: NYALA_RESULTS_CONTAINER_ID, order: -1, pinned: true, visible: false },
			{ id: OUTPUT_VIEW_ID, order: 1, pinned: true, visible: false },
			...panels.filter(panel => panel.id !== NYALA_RESULTS_CONTAINER_ID && panel.id !== OUTPUT_VIEW_ID)
				.map(panel => builtins.has(panel.id) ? { ...panel, pinned: false } : panel)
		];
		storage.store(key, JSON.stringify(pins), StorageScope.PROFILE, StorageTarget.USER);
	}
}

registerWorkbenchContribution2(NyalaPanelDefaultsContribution.ID, NyalaPanelDefaultsContribution, WorkbenchPhase.BlockStartup);

class NyalaResultsRevealContribution extends Disposable {

	static readonly ID = 'workbench.contrib.nyalaResultsReveal';

	private lastRequestId: string | undefined;

	constructor(
		@INyalaQueryExecutionService executionService: INyalaQueryExecutionService,
		@IViewsService viewsService: IViewsService,
	) {
		super();
		this._register(executionService.onDidChangeExecution(record => {
			const revealId = record.snapshot.scriptId ?? record.requestId;
			if (isNyalaPreviewQuery(record.snapshot.queryId) || record.abandoned || revealId === this.lastRequestId || executionService.getExecution(record.snapshot.queryId)?.requestId !== record.requestId) {
				return;
			}
			this.lastRequestId = revealId;
			void viewsService.openView(NYALA_RESULTS_VIEW_ID, false).catch(() => undefined);
		}));
	}
}

registerWorkbenchContribution2(NyalaResultsRevealContribution.ID, NyalaResultsRevealContribution, WorkbenchPhase.AfterRestored);
