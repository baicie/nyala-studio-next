/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './nyalaOutput.css';
import { $, append } from '../../../../../base/browser/dom.js';
import { renderIcon } from '../../../../../base/browser/ui/iconLabel/iconLabels.js';
import { toAction } from '../../../../../base/common/actions.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { isWeb } from '../../../../../base/common/platform.js';
import { localize } from '../../../../../nls.js';
import { IActionViewItemService } from '../../../../../platform/actions/browser/actionViewItemService.js';
import { ActionWidgetDropdownActionViewItem } from '../../../../../platform/actions/browser/actionWidgetDropdownActionViewItem.js';
import { MenuId, SubmenuItemAction } from '../../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { NYALA_RUNTIME_LOG_ID } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../../common/contributions.js';

const showOutputChannels = 'workbench.action.showOutputChannels';

class NyalaOutputPicker extends ActionWidgetDropdownActionViewItem {
	protected override renderLabel(element: HTMLElement): null {
		const active = this.action instanceof SubmenuItemAction && this.action.actions.find(channel => channel.checked);
		element.classList.add('nyala-output-picker');
		append(element, $('span')).textContent = active ? active.label : this.action.label;
		append(element, renderIcon(Codicon.chevronDown)).setAttribute('aria-hidden', 'true');
		this.setAriaLabelAttributes(element);
		return null;
	}
}

class NyalaOutputContribution extends Disposable implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.nyalaOutput';

	constructor(
		@IStorageService storage: IStorageService,
		@IActionViewItemService viewItems: IActionViewItemService,
		@ICommandService commands: ICommandService,
	) {
		super();
		if (isWeb) {
			return;
		}

		// OutputService consumes this preference when the main process logger registers.
		// Calling showChannel at startup would also open the panel.
		storage.store('output.activechannel', NYALA_RUNTIME_LOG_ID, StorageScope.WORKSPACE, StorageTarget.MACHINE);
		this._register(viewItems.register(MenuId.ViewTitle, 'workbench.output.menu.switchOutput', (action, _options, instantiationService) => {
			const runtime = action instanceof SubmenuItemAction && action.actions.find(channel => channel.id === `workbench.action.output.show.${NYALA_RUNTIME_LOG_ID}`);
			if (!runtime) {
				return undefined;
			}
			const showAll = toAction({
				id: showOutputChannels,
				label: localize('nyala.output.showAll', 'Show All Logs...'),
				run: () => commands.executeCommand(showOutputChannels),
			});
			return instantiationService.createInstance(NyalaOutputPicker, action, { actions: [runtime, showAll] });
		}));
	}
}

registerWorkbenchContribution2(NyalaOutputContribution.ID, NyalaOutputContribution, WorkbenchPhase.BlockStartup);
