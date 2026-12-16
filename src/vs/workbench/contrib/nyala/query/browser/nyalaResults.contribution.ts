/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The native Workbench Panel entry for N-204. It is registered like the built-in Panel views and
// contains no second tab system. The view reads the window-level result model; this contribution
// only decides when the Panel should be revealed for a new execution.

import { Codicon } from '../../../../../base/common/codicons.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize, localize2 } from '../../../../../nls.js';
import { InstantiationType, registerSingleton } from '../../../../../platform/instantiation/common/extensions.js';
import { SyncDescriptor } from '../../../../../platform/instantiation/common/descriptors.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { registerIcon } from '../../../../../platform/theme/common/iconRegistry.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../../common/contributions.js';
import { ViewContainerLocation, Extensions as ViewExtensions, IViewContainersRegistry, IViewsRegistry } from '../../../../common/views.js';
import { ViewPaneContainer } from '../../../../browser/parts/views/viewPaneContainer.js';
import { IViewsService } from '../../../../services/views/common/viewsService.js';
import { INyalaQueryExecutionService } from '../common/nyalaQueryExecutionService.js';
import { INyalaQueryResultsService, NyalaQueryResultsService } from '../common/nyalaQueryResultsService.js';
import { NyalaResultsView, NYALA_RESULTS_VIEW_ID } from './nyalaResultsView.js';

export const NYALA_RESULTS_CONTAINER_ID = 'nyala.results.container';

registerSingleton(INyalaQueryResultsService, NyalaQueryResultsService, InstantiationType.Delayed);

const resultsIcon = registerIcon('nyala-results-view-icon', Codicon.table, localize('nyala.results.icon', 'Nyala results view icon'));

const container = Registry.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry).registerViewContainer({
	id: NYALA_RESULTS_CONTAINER_ID,
	title: localize2('nyala.results.container', 'SQL Results'),
	icon: resultsIcon,
	ctorDescriptor: new SyncDescriptor(ViewPaneContainer, [NYALA_RESULTS_CONTAINER_ID, { mergeViewWithContainerWhenSingleView: true }]),
	storageId: NYALA_RESULTS_CONTAINER_ID,
	order: 4,
}, ViewContainerLocation.Panel, { doNotRegisterOpenCommand: true });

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
	},
}], container);

class NyalaResultsRevealContribution extends Disposable {

	static readonly ID = 'workbench.contrib.nyalaResultsReveal';

	private lastRequestId: string | undefined;

	constructor(
		@INyalaQueryExecutionService executionService: INyalaQueryExecutionService,
		@IViewsService viewsService: IViewsService,
	) {
		super();
		this._register(executionService.onDidChangeExecution(record => {
			if (record.abandoned || record.requestId === this.lastRequestId || executionService.getExecution(record.snapshot.queryId)?.requestId !== record.requestId) {
				return;
			}
			this.lastRequestId = record.requestId;
			void viewsService.openView(NYALA_RESULTS_VIEW_ID, false).catch(() => undefined);
		}));
	}
}

registerWorkbenchContribution2(NyalaResultsRevealContribution.ID, NyalaResultsRevealContribution, WorkbenchPhase.AfterRestored);
