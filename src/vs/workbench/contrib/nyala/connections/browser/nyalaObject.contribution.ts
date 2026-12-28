/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../../nls.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { SyncDescriptor } from '../../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../../browser/editor.js';
import { EditorExtensions } from '../../../../common/editor.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { favoriteOf, INyalaObjectLocation, NYALA_OPEN_DATABASE_OBJECT, sameSession } from '../common/nyalaCatalog.js';
import { INyalaConnectionService } from '../common/nyalaConnectionService.js';
import { NyalaObjectEditor, NyalaObjectInput } from './nyalaObjectEditor.js';
import { NyalaObjectEdits } from './nyalaObjectEdits.js';

Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(NyalaObjectEditor, NyalaObjectEditor.ID, localize('nyala.object.editor', "Database Object")),
	[new SyncDescriptor(NyalaObjectInput)]
);

CommandsRegistry.registerCommand(NYALA_OPEN_DATABASE_OBJECT, async (accessor, location?: INyalaObjectLocation) => {
	const service = accessor.get(INyalaConnectionService);
	const editors = accessor.get(IEditorService);
	const notifications = accessor.get(INotificationService);
	const row = service.connections.find(candidate => candidate.profile.profileId === location?.handle?.profileId);
	const object = location && favoriteOf({ kind: location.kind ?? 'table', name: location.name, schema: location.schema });
	if (!location?.handle || !object || object.kind === 'index' || !row?.handle || row.status !== 'connected' || !sameSession(location.handle, row.handle) ||
		(row.profile.target.driver !== 'sqlite' && !object.schema) || (location.column !== undefined && typeof location.column !== 'string')) {
		notifications.warn(localize('nyala.object.unavailable', "Open a table or view from a connected database."));
		return;
	}
	// Reuse the actual handle, never a caller-provided target. The editor cannot reconnect.
	const target: INyalaObjectLocation = { handle: row.handle, name: object.name, kind: location.kind, schema: object.schema };
	const existing = editors.editors.find((input): input is NyalaObjectInput => input instanceof NyalaObjectInput && input.refersTo(target));
	const input = existing ?? new NyalaObjectInput(target, row.profile.displayName,
		target.kind === 'table' ? accessor.get(IInstantiationService).createInstance(NyalaObjectEdits) : undefined);
	try {
		const pane = await editors.openEditor(input, { pinned: true, revealIfOpened: true });
		if (location.column !== undefined && pane instanceof NyalaObjectEditor && pane.input === input) {
			pane.revealColumn(location.column);
		}
	} finally {
		if (!existing && !editors.editors.includes(input)) {
			input.dispose();
		}
	}
});
