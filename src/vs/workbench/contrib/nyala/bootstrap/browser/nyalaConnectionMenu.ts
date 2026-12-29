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
import { editProfile } from '../../connections/browser/nyalaProfileActions.js';
import { NYALA_OPEN_DATABASE_OBJECT, qualifiedName, sameFavorite } from '../../connections/common/nyalaCatalog.js';
import { favoriteForRow, INyalaConnectionNode, locationForRow, NyalaConnectionNodeKind } from '../../connections/browser/nyalaConnectionsTree.js';
import { INyalaConnectionService, supportsDriver } from '../../connections/common/nyalaConnectionService.js';
import { NYALA_OPEN_SCHEMA } from '../../connections/common/nyalaSchemaService.js';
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
	return `SELECT * FROM ${qualifiedName(name, schema, driver)};`;
}

// A tree action is an explicit choice of profile. Never bind the previously active editor or execute SQL.
async function openQuery(accessor: ServicesAccessor, profileId: string, objectName?: string, schema?: string, driver: NyalaSqlDialect = 'sqlite', count = false): Promise<void> {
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
		input.setText(count ? `SELECT COUNT(*) FROM ${qualifiedName(objectName, schema, driver)};` : generateSelect(objectName, schema, driver));
	}
	const result = await contexts.bind(input.getContext(), profileId);
	if (!result.ok) {
		notifications.warn(result.message);
	}
}

export function connectionMenuActions(accessor: ServicesAccessor, row: INyalaConnectionNode | null, filter?: () => Promise<void>): IAction[] {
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
	const organize: IAction[] = [];
	const copy: IAction[] = [];
	const manage: IAction[] = [];

	if (state.status === 'connected') {
		if (row.kind === NyalaConnectionNodeKind.Object && (row.group === 'tables' || row.group === 'views') && row.objectName !== undefined) {
			const location = locationForRow(connections, row);
			if (location) {
				queries.push(toAction({ id: NYALA_OPEN_DATABASE_OBJECT, label: localize('nyala.menu.open', "Open Object"), enabled: supported, run: () => commands.executeCommand(NYALA_OPEN_DATABASE_OBJECT, location) }));
			}
			queries.push(toAction({ id: 'nyala.menu.select', label: localize('nyala.menu.select', 'Generate SELECT'), enabled: supported, run: () => instantiation.invokeFunction(openQuery, profileId, row.objectName, row.schema, target.driver) }));
			queries.push(toAction({ id: 'nyala.menu.count', label: localize('nyala.menu.count', "Generate COUNT"), enabled: supported, run: () => instantiation.invokeFunction(openQuery, profileId, row.objectName, row.schema, target.driver, true) }));
		}
		const object = favoriteForRow(row);
		const folder = row.kind === NyalaConnectionNodeKind.Group && (row.group === 'tables' || row.group === 'views');
		const handle = state.handle;
		if (handle && (isProfile || row.kind === NyalaConnectionNodeKind.Schema || folder || (object && object.kind !== 'index'))) {
			const view = row.group === 'views';
			const label = folder
				? view ? localize('nyala.schema.createViewMenu', "Create View...") : localize('nyala.schema.createTableMenu', "Create Table...")
				: object?.kind === 'view' && target.driver === 'sqlite'
					? localize('nyala.schema.dropViewMenu', "Review Drop View...")
					: localize('nyala.schema.openMenu', "Open Schema Designer...");
			queries.push(toAction({
				id: NYALA_OPEN_SCHEMA, label,
				enabled: supported && connections.runtimeState.supportsSchemaChanges === true && (target.driver !== 'mysql' || !row.schema || row.schema === target.database),
				run: () => commands.executeCommand(NYALA_OPEN_SCHEMA, {
					handle, schema: row.schema, table: object?.name, kind: object?.kind,
					operation: folder && view ? 'createView' : undefined
				})
			}));
		}
		if (object && connections.manageProfile) {
			const saved = state.profile.favorites?.some(item => sameFavorite(item, object));
			const notifications = accessor.get(INotificationService);
			organize.push(toAction({
				id: 'nyala.menu.favorite',
				label: saved ? localize('nyala.menu.unfavorite', "Remove from Favorites") : localize('nyala.menu.favorite', "Add to Favorites"),
				run: () => {
					try {
						connections.manageProfile?.(profileId, { kind: 'favorite', object });
					} catch (error) {
						notifications.error(error);
					}
				},
			}));
		}
		if (row.kind === NyalaConnectionNodeKind.Group && filter) {
			organize.push(toAction({ id: 'nyala.menu.filter', label: localize('nyala.menu.filter', "Filter Objects..."), run: filter }));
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
	if (row.kind === NyalaConnectionNodeKind.Profile && connections.manageProfile) {
		const edit = (kind: 'rename' | 'duplicate' | 'group' | 'password', label: string) => toAction({
			id: 'nyala.menu.' + kind,
			label,
			enabled: !busy,
			run: () => instantiation.invokeFunction(editProfile, state.profile, kind),
		});
		organize.push(edit('group', localize('nyala.menu.group', "Move to Group...")));
		manage.push(edit('rename', localize('nyala.menu.rename', "Rename Connection...")), edit('duplicate', localize('nyala.menu.duplicate', "Duplicate Connection...")));
		if (target.driver !== 'sqlite' && connections.setPassword && supported) {
			manage.push(edit('password', localize('nyala.menu.password', "Set Password...")));
		}
	}
	return Separator.join(queries, session, organize, copy, manage);
}
