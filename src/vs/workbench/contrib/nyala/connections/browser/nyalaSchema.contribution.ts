/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize, localize2 } from '../../../../../nls.js';
import { Action2, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { SyncDescriptor } from '../../../../../platform/instantiation/common/descriptors.js';
import { InstantiationType, registerSingleton } from '../../../../../platform/instantiation/common/extensions.js';
import { IInstantiationService, ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../../browser/editor.js';
import { EditorExtensions } from '../../../../common/editor.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { sameSession } from '../common/nyalaCatalog.js';
import { connectionTargetLabel, INyalaConnectionService } from '../common/nyalaConnectionService.js';
import { INyalaSchemaService, INyalaSchemaTarget, NYALA_OPEN_SCHEMA } from '../common/nyalaSchemaService.js';
import { NyalaSchemaEditor, NyalaSchemaInput } from './nyalaSchemaEditor.js';
import { NyalaSchemaService } from './nyalaSchemaService.js';

registerSingleton(INyalaSchemaService, NyalaSchemaService, InstantiationType.Delayed);
Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(NyalaSchemaEditor, NyalaSchemaEditor.ID, localize('nyala.schema.designer', "Schema Designer")),
	[new SyncDescriptor(NyalaSchemaInput)]
);

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: NYALA_OPEN_SCHEMA,
			title: localize2('nyala.schema.open', "Nyala: Open Schema Designer"),
			f1: true
		});
	}

	override async run(accessor: ServicesAccessor, hint?: Pick<INyalaSchemaTarget, 'handle' | 'schema' | 'table' | 'kind' | 'operation'>): Promise<void> {
		const connections = accessor.get(INyalaConnectionService);
		const instantiation = accessor.get(IInstantiationService);
		const editors = accessor.get(IEditorService);
		const notifications = accessor.get(INotificationService);
		const connected = connections.connections.filter(row => row.status === 'connected' && row.handle);
		if (!connections.runtimeState.supportsSchemaChanges || !connected.length) {
			notifications.warn(localize('nyala.schema.require', "Connect to a database with schema change support first."));
			return;
		}
		let handle = hint?.handle;
		if (!hint) {
			const choice = await accessor.get(IQuickInputService).pick(connected.map(row => ({
				label: row.profile.displayName, description: connectionTargetLabel(row.profile.target), handle: row.handle
			})), { placeHolder: localize('nyala.schema.select', "Choose the connection for the schema designer") });
			if (!choice) {
				return;
			}
			handle = choice.handle;
		}
		// An external command can only suggest an initial form. Resolve its target from the live service.
		const row = connections.connections.find(candidate => handle && sameSession(handle, candidate.handle));
		if (row?.status !== 'connected' || !row.handle) {
			notifications.warn(localize('nyala.schema.changed', "The session changed. Choose a connected database again."));
			return;
		}
		const { target, displayName } = row.profile;
		const schema = target.driver === 'sqlite' ? 'main' : target.driver === 'mysql' ? target.database : 'public';
		const selected = typeof hint?.schema === 'string' && hint.schema.length <= 1024 ? hint.schema : schema;
		if (target.driver !== 'postgresql' && selected !== schema) {
			notifications.warn(localize('nyala.schema.otherDatabase', "Connect to the selected database directly before changing its schema."));
			return;
		}
		const table = typeof hint?.table === 'string' && hint.table.length <= 1024 ? hint.table : undefined;
		const input = instantiation.createInstance(NyalaSchemaInput, {
			handle: row.handle, profileName: displayName, driver: target.driver, schema: selected, table,
			kind: table ? hint?.kind === 'view' ? 'view' : 'table' : undefined,
			operation: hint?.operation === 'createView' ? 'createView' : undefined,
		});
		try {
			await editors.openEditor(input, { pinned: true });
		} finally {
			if (!editors.editors.includes(input)) {
				input.dispose();
			}
		}
	}
});
