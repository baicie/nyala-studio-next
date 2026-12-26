/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IAction, Separator, toAction } from '../../../../../base/common/actions.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { localize } from '../../../../../nls.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { IInstantiationService, ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { INyalaConnectionNode, NyalaConnectionNodeKind } from '../../connections/browser/nyalaConnectionsTree.js';
import { INyalaConnectionService, supportsDriver } from '../../connections/common/nyalaConnectionService.js';
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { NyalaQueryEditorInput } from '../../query/common/nyalaQueryEditorInput.js';
import { nyalaQueryResource } from '../../query/common/nyalaQueryResource.js';
import { NyalaSqlDialect } from '../../query/common/nyalaSqlStatements.js';

export const NYALA_ADD_SQLITE_CONNECTION_COMMAND_ID = 'nyala.connection.add';
export const NYALA_ADD_POSTGRESQL_CONNECTION_COMMAND_ID = 'nyala.connection.addPostgreSQL';
export const NYALA_ADD_MYSQL_CONNECTION_COMMAND_ID = 'nyala.connection.addMySQL';
export const NYALA_CONNECT_COMMAND_ID = 'nyala.connection.connect';
export const NYALA_DISCONNECT_COMMAND_ID = 'nyala.connection.disconnect';
export const NYALA_REFRESH_CONNECTIONS_COMMAND_ID = 'nyala.connection.refresh';

/** Quote the schema and object separately. Dots inside either identifier are literal. */
export function generateSelect(name: string, schema?: string, driver: NyalaSqlDialect = 'sqlite'): string {
	const delimiter = driver === 'mysql' ? '`' : '"';
	const quote = (identifier: string) => delimiter + identifier.replaceAll(delimiter, delimiter + delimiter) + delimiter;
	return `SELECT * FROM ${schema === undefined ? '' : quote(schema) + '.'}${quote(name)};`;
}

// A tree action is an explicit choice of profile. Never bind the previously active editor or execute SQL.
async function openQuery(accessor: ServicesAccessor, profileId: string, objectName?: string, schema?: string, driver?: NyalaSqlDialect): Promise<void> {
	const editors = accessor.get(IEditorService);
	const contexts = accessor.get(INyalaQueryContextService);
	const notifications = accessor.get(INotificationService);
	const queryId = generateUuid();
	const pane = await editors.openEditor({ resource: nyalaQueryResource(queryId), label: objectName, options: { pinned: true } });
	const input = pane?.input;
	if (!(input instanceof NyalaQueryEditorInput) || input.queryId !== queryId || input.isDisposed()) {
		return;
	}
	if (objectName !== undefined) {
		input.setText(generateSelect(objectName, schema, driver));
	}
	const result = await contexts.bind(input.getContext(), profileId);
	if (!result.ok) {
		notifications.warn(result.message);
	}
}

export function connectionMenuActions(accessor: ServicesAccessor, row: INyalaConnectionNode | null): IAction[] {
	const commands = accessor.get(ICommandService);
	const connections = accessor.get(INyalaConnectionService);
	const add = toAction({
		id: NYALA_ADD_SQLITE_CONNECTION_COMMAND_ID,
		label: localize('nyala.menu.add', 'Add SQLite Connection...'),
		run: () => commands.executeCommand(NYALA_ADD_SQLITE_CONNECTION_COMMAND_ID)
	});
	if (!row) {
		return [add, toAction({
			id: NYALA_ADD_POSTGRESQL_CONNECTION_COMMAND_ID,
			label: localize('nyala.menu.addPostgreSQL', "Add PostgreSQL Connection..."),
			enabled: connections.canUsePostgreSQL === true,
			run: () => commands.executeCommand(NYALA_ADD_POSTGRESQL_CONNECTION_COMMAND_ID)
		}), toAction({
			id: NYALA_ADD_MYSQL_CONNECTION_COMMAND_ID,
			label: localize('nyala.menu.addMySQL', "Add MySQL Connection..."),
			enabled: connections.canUseMySQL === true,
			run: () => commands.executeCommand(NYALA_ADD_MYSQL_CONNECTION_COMMAND_ID)
		}), toAction({
			id: NYALA_REFRESH_CONNECTIONS_COMMAND_ID,
			label: localize('nyala.menu.refreshAll', 'Refresh Connections'),
			enabled: connections.connections.some(candidate => candidate.status === 'connected'),
			run: () => commands.executeCommand(NYALA_REFRESH_CONNECTIONS_COMMAND_ID)
		})];
	}

	const state = connections.connections.find(candidate => candidate.profile.profileId === row.profileId);
	if (!state) {
		return [add];
	}
	const { profileId, target } = state.profile;
	const supported = supportsDriver(connections, target.driver);
	const clipboard = accessor.get(IClipboardService);
	const instantiation = accessor.get(IInstantiationService);
	const isProfile = row.kind === NyalaConnectionNodeKind.Profile || row.kind === NyalaConnectionNodeKind.Status;
	const busy = state.status === 'connecting' || state.status === 'testing';
	const queries: IAction[] = [];
	const session: IAction[] = [];
	const copy: IAction[] = [];

	if (state.status === 'connected') {
		if (row.kind === NyalaConnectionNodeKind.Object && (row.group === 'tables' || row.group === 'views') && row.objectName !== undefined) {
			queries.push(toAction({ id: 'nyala.menu.select', label: localize('nyala.menu.select', 'Generate SELECT'), enabled: supported, run: () => instantiation.invokeFunction(openQuery, profileId, row.objectName, row.schema, target.driver) }));
		}
		session.push(toAction({ id: 'nyala.menu.refresh', label: localize('nyala.menu.refresh', 'Refresh'), run: () => connections.refresh(profileId) }));
	}
	if (state.status === 'connected' || (isProfile && state.status === 'disconnected')) {
		queries.push(toAction({ id: 'nyala.menu.newQuery', label: localize('nyala.menu.newQuery', 'New Query'), enabled: supported, run: () => instantiation.invokeFunction(openQuery, profileId) }));
	}
	if (isProfile && !busy) {
		if (state.handle) {
			session.push(toAction({ id: NYALA_DISCONNECT_COMMAND_ID, label: localize('nyala.menu.disconnect', 'Disconnect'), run: () => commands.executeCommand(NYALA_DISCONNECT_COMMAND_ID, profileId) }));
		} else {
			session.push(toAction({ id: NYALA_CONNECT_COMMAND_ID, label: localize('nyala.menu.connect', 'Connect'), enabled: supported, run: () => commands.executeCommand(NYALA_CONNECT_COMMAND_ID, profileId) }));
		}
	}
	if (row.kind === NyalaConnectionNodeKind.Profile || row.kind === NyalaConnectionNodeKind.Schema || row.kind === NyalaConnectionNodeKind.Object || row.kind === NyalaConnectionNodeKind.Column) {
		copy.push(toAction({ id: 'nyala.menu.copyName', label: localize('nyala.menu.copyName', 'Copy Name'), run: () => clipboard.writeText(row.label) }));
	}
	if (isProfile && target.driver === 'sqlite') {
		copy.push(toAction({ id: 'nyala.menu.copyPath', label: localize('nyala.menu.copyPath', 'Copy Path'), run: () => clipboard.writeText(target.path) }));
	}
	return Separator.join(queries, session, copy);
}
