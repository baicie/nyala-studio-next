/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { ActivitybarPart } from '../../../../browser/parts/activitybar/activitybarPart.js';
import { AccountsActivityActionViewItem } from '../../../../browser/parts/globalCompositeBar.js';
import { IWorkbenchContribution } from '../../../../common/contributions.js';
import { ViewContainerLocation } from '../../../../common/views.js';
import { IWorkbenchLayoutService, Parts } from '../../../../services/layout/browser/layoutService.js';
import { IPaneCompositePartService, IPinnedViewContainerState } from '../../../../services/panecomposite/browser/panecomposite.js';
import { VIEWLET_ID as SEARCH } from '../../../../services/search/common/search.js';
import { VIEWLET_ID as DEBUG } from '../../../debug/common/debug.js';
import { VIEWLET_ID as EXTENSIONS } from '../../../extensions/common/extensions.js';
import { VIEWLET_ID as EXPLORER } from '../../../files/common/files.js';
import { VIEWLET_ID as SCM } from '../../../scm/common/scm.js';

export const NYALA_CONNECTIONS_CONTAINER_ID = 'nyala.connections.container';
const layoutKey = 'nyala.activityBar.defaults.v1';
const previousOrder = [EXPLORER, SEARCH, SCM, DEBUG, EXTENSIONS, NYALA_CONNECTIONS_CONTAINER_ID];
const hidden = new Set([SEARCH, SCM, DEBUG]);

/** Seed the native profile pins before the bar renders. Leave custom layouts and per-window overrides alone. */
export function applyNyalaActivityBarDefaults(storage: IStorageService): boolean {
	// Accounts has its own preference, independent of the one-time pin migration.
	const accountsKey = AccountsActivityActionViewItem.ACCOUNTS_VISIBILITY_PREFERENCE_KEY;
	if (storage.getBoolean(accountsKey, StorageScope.PROFILE) === undefined) {
		storage.store(accountsKey, false, StorageScope.PROFILE, StorageTarget.USER);
	}

	if (storage.getBoolean(layoutKey, StorageScope.PROFILE)) {
		return false;
	}

	const key = ActivitybarPart.pinnedViewContainersKey;
	const saved = storage.getObject<IPinnedViewContainerState[]>(key, StorageScope.PROFILE, []);
	const known = saved.filter(item => previousOrder.includes(item.id));
	const legacy = known.length === previousOrder.length && known.every((item, index) => item.pinned && item.id === previousOrder[index]);
	storage.store(layoutKey, true, StorageScope.PROFILE, StorageTarget.USER);
	if (saved.length && !legacy) {
		return false;
	}

	const items = saved.length ? saved : previousOrder.map((id, order) => ({ id, order, pinned: true, visible: false }));
	const database = items.find(item => item.id === NYALA_CONNECTIONS_CONTAINER_ID)!;
	const pins = [
		{ ...database, order: -1 },
		...items.filter(item => item !== database).map(item => hidden.has(item.id) ? { ...item, pinned: false } : item)
	];
	storage.store(key, JSON.stringify(pins), StorageScope.PROFILE, StorageTarget.USER);
	return true;
}

export class NyalaActivityBarContribution implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.nyalaActivityBar';

	constructor(
		@IStorageService storageService: IStorageService,
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
		@IPaneCompositePartService panes: IPaneCompositePartService,
	) {
		if (applyNyalaActivityBarDefaults(storageService) && storageService.isNew(StorageScope.WORKSPACE)) {
			// A fresh, empty window starts with a collapsed sidebar. Never reopen a user's closed sidebar on reload.
			layoutService.whenRestored.then(() => {
				if (!layoutService.isVisible(Parts.SIDEBAR_PART) && !layoutService.isZenModeActive() && !layoutService.isAuxiliaryBarMaximized()) {
					return panes.openPaneComposite(NYALA_CONNECTIONS_CONTAINER_ID, ViewContainerLocation.Sidebar, false);
				}
				return undefined;
			});
		}
	}
}
