/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler, Throttler } from '../../../../../base/common/async.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { Event } from '../../../../../base/common/event.js';
import { escapeIcons } from '../../../../../base/common/iconLabels.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { localize } from '../../../../../nls.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { INyalaMetadataListObjectsResultObjectsItem } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { IQuickInputService, IQuickPickItem } from '../../../../../platform/quickinput/common/quickInput.js';
import { NYALA_OPEN_DATABASE_OBJECT, sameSession } from '../common/nyalaCatalog.js';
import { connectionTargetDescription, INyalaConnectionHandle, INyalaConnectionService } from '../common/nyalaConnectionService.js';

interface IObjectItem extends IQuickPickItem {
	readonly object?: INyalaMetadataListObjectsResultObjectsItem;
	readonly next?: string;
}

export function filterError(value: string): string | undefined {
	if ([...value].length > 128 || /[\p{Cs}\p{Cc}]/u.test(value)) {
		return localize('nyala.find.invalid', "Use up to 128 characters without control characters.");
	}
	return undefined;
}

function objectItem(object: INyalaMetadataListObjectsResultObjectsItem): IObjectItem {
	const icon = object.kind === 'schema' ? Codicon.symbolNamespace : object.kind === 'table' ? Codicon.table : object.kind === 'view' ? Codicon.eye : Codicon.listSelection;
	return {
		object,
		label: escapeIcons(object.name),
		iconClass: ThemeIcon.asClassName(icon),
		description: object.kind === 'schema' ? undefined : object.kind === 'table' ? localize('nyala.find.table', "Table")
			: object.kind === 'view' ? localize('nyala.find.view', "View") : localize('nyala.find.index', "Index · Copy Name"),
		alwaysShow: true,
	};
}

/** Driver-side filtering runs before paging. One in-flight request, one pending search, one visible page. */
async function pickObject(input: IQuickInputService, service: INyalaConnectionService, handle: INyalaConnectionHandle, title: string, schemas: boolean, schema?: string): Promise<INyalaMetadataListObjectsResultObjectsItem | undefined> {
	const store = new DisposableStore();
	try {
		const picker = store.add(input.createQuickPick<IObjectItem>());
		picker.title = title;
		picker.placeholder = schemas ? localize('nyala.find.schema', "Find a schema or database") : localize('nyala.find.object', "Find a table, view or index");
		picker.matchOnLabel = false;
		picker.sortByLabel = false;
		const catalog = service.catalog(handle.profileId);
		const current = () => catalog && service.catalog(handle.profileId) === catalog &&
			sameSession(handle, service.connections.find(row => row.profile.profileId === handle.profileId)?.handle);
		if (!current()) {
			return;
		}
		let version = 0;
		let selection: INyalaMetadataListObjectsResultObjectsItem | undefined;
		const throttler = store.add(new Throttler());
		const load = (cursor?: string) => {
			const search = picker.value;
			const id = ++version;
			picker.validationMessage = filterError(search);
			picker.busy = !picker.validationMessage;
			picker.items = [];
			if (picker.validationMessage) {
				return;
			}
			void throttler.queue(async token => {
				if (token.isCancellationRequested || id !== version) {
					return;
				}
				try {
					const page = await service.listObjects(handle, schemas ? ['schema'] : ['table', 'view', 'index'], cursor, schema, search || undefined);
					if (token.isCancellationRequested || id !== version || !current()) {
						return;
					}
					if (page.objects.some(object => (object.kind === 'schema') !== schemas || (schema !== undefined && object.schema !== schema))) {
						throw new Error('Unexpected metadata scope');
					}
					const items = page.objects.map(objectItem);
					if (page.hasMore) {
						if (!page.nextCursor || page.nextCursor === cursor || !items.length) {
							throw new Error('Invalid metadata cursor');
						}
						items.push({ label: localize('nyala.find.next', "Next Page"), next: page.nextCursor, alwaysShow: true });
					}
					picker.items = items;
					if (!items.length) {
						picker.validationMessage = localize('nyala.find.none', "No matching objects visible to this account.");
					}
				} catch {
					if (!token.isCancellationRequested && id === version) {
						picker.validationMessage = localize('nyala.find.failed', "Could not load objects. Check the connection and try again.");
					}
				} finally {
					if (!token.isCancellationRequested && id === version) {
						picker.busy = false;
					}
				}
			});
		};
		const scheduler = store.add(new RunOnceScheduler(() => load(), 180));
		store.add(picker.onDidChangeValue(() => {
			version++;
			picker.items = [];
			picker.busy = true;
			scheduler.schedule();
		}));
		store.add(service.onDidChangeConnections(() => {
			if (!current()) {
				picker.hide();
			}
		}));
		store.add(picker.onDidAccept(() => {
			const item = picker.selectedItems[0] ?? picker.activeItems[0];
			if (picker.busy || !item || !current()) {
				return;
			}
			if (item.next) {
				load(item.next);
			} else {
				selection = item.object;
				picker.hide();
			}
		}));
		const hidden = Event.toPromise(picker.onDidHide);
		picker.show();
		load();
		await hidden;
		return current() ? selection : undefined;
	} finally {
		store.dispose();
	}
}

export async function findDatabaseObject(accessor: ServicesAccessor): Promise<void> {
	const input = accessor.get(IQuickInputService);
	const service = accessor.get(INyalaConnectionService);
	const notifications = accessor.get(INotificationService);
	const commands = accessor.get(ICommandService);
	const clipboard = accessor.get(IClipboardService);
	const profiles = service.connections.filter(row => row.status === 'connected' && row.handle).map(row => ({
		row, label: escapeIcons(row.profile.displayName), description: escapeIcons(connectionTargetDescription(row.profile.target)),
	}));
	if (!profiles.length) {
		notifications.info(localize('nyala.find.connect', "Connect to a database before searching for objects."));
		return;
	}
	const chosen = profiles.length === 1 ? profiles[0] : await input.pick(profiles, { title: localize('nyala.find.profile', "Choose a Connection") });
	const handle = chosen?.row.handle;
	if (!chosen || !handle) {
		return;
	}
	let schema: string | undefined;
	if (chosen.row.profile.target.driver !== 'sqlite') {
		schema = (await pickObject(input, service, handle, chosen.label, true))?.name;
		if (!schema) {
			return;
		}
	}
	const title = schema ? localize('nyala.find.title', "{0} · {1}", chosen.label, escapeIcons(schema)) : chosen.label;
	const object = await pickObject(input, service, handle, title, false, schema);
	if (object?.kind === 'table' || object?.kind === 'view') {
		await commands.executeCommand(NYALA_OPEN_DATABASE_OBJECT, { handle, name: object.name, kind: object.kind, schema });
	} else if (object?.kind === 'index') {
		await clipboard.writeText(object.name);
	}
}
