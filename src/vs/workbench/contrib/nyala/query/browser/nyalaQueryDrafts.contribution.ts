/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize, localize2 } from '../../../../../nls.js';
import { Action2, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ConfigurationScope, Extensions as ConfigurationExtensions, IConfigurationRegistry } from '../../../../../platform/configuration/common/configurationRegistry.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../../common/contributions.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { INyalaQueryDocumentService } from '../common/nyalaQueryDocumentService.js';
import { NYALA_RESTORE_DRAFTS } from '../common/nyalaQueryDrafts.js';
import { nyalaQueryResource } from '../common/nyalaQueryResource.js';

Registry.as<IConfigurationRegistry>(ConfigurationExtensions.Configuration).registerConfiguration({
	id: 'nyala',
	title: localize('nyala.query.settings', 'Nyala'),
	properties: {
		[NYALA_RESTORE_DRAFTS]: {
			type: 'boolean',
			default: false,
			scope: ConfigurationScope.MACHINE,
			ignoreSync: true,
			description: localize('nyala.query.restoreDrafts', 'Save untitled SQL queries in plain text on this computer and restore them when you reopen the same workspace. SQL may contain sensitive data. Restoring a draft never connects or runs SQL. Turning this off clears drafts in open workspaces.'),
		},
	},
});

class NyalaQueryDraftRestoreContribution implements IWorkbenchContribution {
	static readonly ID = 'workbench.contrib.nyalaQueryDraftRestore';

	constructor(
		@INyalaQueryDocumentService documents: INyalaQueryDocumentService,
		@IEditorService editors: IEditorService,
	) {
		void documents.drafts.restore(async queryId => {
			if (!documents.peek(queryId)) {
				await editors.openEditor({
					resource: nyalaQueryResource(queryId),
					options: { pinned: true, inactive: !!editors.activeEditor, preserveFocus: true }
				});
			}
			return documents.peek(queryId);
		});
	}
}

registerWorkbenchContribution2(NyalaQueryDraftRestoreContribution.ID, NyalaQueryDraftRestoreContribution, WorkbenchPhase.AfterRestored);

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'nyala.query.clearDrafts',
			title: localize2('nyala.query.clearDrafts', 'Nyala: Clear Local SQL Drafts'),
			f1: true,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const drafts = accessor.get(INyalaQueryDocumentService).drafts;
		const notifications = accessor.get(INotificationService);
		const { confirmed } = await accessor.get(IDialogService).confirm({
			type: 'warning',
			message: localize('nyala.query.confirmClear', 'Delete all local SQL drafts for this workspace?'),
			detail: localize('nyala.query.clearDetail', 'Open queries and saved files will stay unchanged. If recovery is enabled, editing an untitled query creates a new draft.'),
			primaryButton: localize('nyala.query.clearButton', 'Clear Drafts'),
		});
		if (confirmed) {
			try {
				await drafts.clear();
				notifications.info(localize('nyala.query.cleared', 'Local SQL drafts cleared for this workspace.'));
			} catch {
				notifications.error(localize('nyala.query.clearFailed', 'Could not clear local SQL drafts. Check the disk permissions and try again.'));
			}
		}
	}
});
