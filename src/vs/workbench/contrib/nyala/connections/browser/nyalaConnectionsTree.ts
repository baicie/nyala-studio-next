/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The tree model of the Connections view (N-201). Rows are derived from the service's connection
// states on every request, so a refresh is a tree update: a profile, its Tables / Views / Indexes
// groups, and the columns of one table or view, which are loaded through the typed bridge only
// when the user expands the object. Nothing here reads a database.

import { IAsyncDataSource, ITreeRenderer, ITreeNode } from '../../../../../base/browser/ui/tree/tree.js';
import { IIdentityProvider, IListVirtualDelegate } from '../../../../../base/browser/ui/list/list.js';
import { IconLabel } from '../../../../../base/browser/ui/iconLabel/iconLabel.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { hasKey } from '../../../../../base/common/types.js';
import { localize } from '../../../../../nls.js';
import { INyalaCatalog, INyalaConnectionHandle, INyalaConnectionService, INyalaConnectionState } from '../common/nyalaConnectionService.js';

export const enum NyalaConnectionNodeKind {
	Profile,
	Status,
	Group,
	Object,
	Column,
	LoadMore,
}

export type NyalaConnectionGroup = 'tables' | 'views' | 'indexes';

const objectKinds = { tables: 'table', views: 'view', indexes: 'index' } as const;

interface IGroupPages {
	readonly objects: Map<string, INyalaConnectionNode>;
	cursor?: string;
	more?: INyalaConnectionNode;
	pending?: Promise<void>;
}

export interface INyalaConnectionNode {
	readonly kind: NyalaConnectionNodeKind;
	/** Row identity, stable across refreshes of the same profile. */
	readonly id: string;
	readonly label: string;
	readonly description?: string;
	readonly profileId?: string;
	readonly group?: NyalaConnectionGroup;
	readonly objectName?: string;
	readonly icon?: ThemeIcon;
}

const GROUPS: readonly { readonly group: NyalaConnectionGroup; readonly label: () => string; readonly icon: ThemeIcon }[] = [
	{ group: 'tables', label: () => localize('nyala.connections.tables', 'Tables'), icon: Codicon.table },
	{ group: 'views', label: () => localize('nyala.connections.views', 'Views'), icon: Codicon.eye },
	{ group: 'indexes', label: () => localize('nyala.connections.indexes', 'Indexes'), icon: Codicon.listSelection },
];

/** The one row a profile has while it is not connected: what happened and what to do next. */
function statusRow(state: INyalaConnectionState): INyalaConnectionNode {
	const id = `${state.profile.profileId}:status`;
	const detail = state.error ? (hasKey(state.error, { data: true }) ? state.error.data.safeDetail ?? state.error.message : state.error.message) : '';
	switch (state.status) {
		case 'testing':
			return { kind: NyalaConnectionNodeKind.Status, id, label: localize('nyala.connections.testing', 'Testing connection...'), description: state.profile.target.path, profileId: state.profile.profileId, icon: Codicon.loading };
		case 'connecting':
			return { kind: NyalaConnectionNodeKind.Status, id, label: localize('nyala.connections.connecting', 'Connecting...'), description: state.profile.target.path, profileId: state.profile.profileId, icon: Codicon.loading };
		case 'lost':
			return { kind: NyalaConnectionNodeKind.Status, id, label: localize('nyala.connections.lost', 'Connection lost'), description: detail || localize('nyala.connections.lost.hint', 'The runtime restarted; connect again.'), profileId: state.profile.profileId, icon: Codicon.warning };
		case 'error':
			return { kind: NyalaConnectionNodeKind.Status, id, label: localize('nyala.connections.failed', 'Connection failed'), description: detail, profileId: state.profile.profileId, icon: Codicon.error };
		default:
			return { kind: NyalaConnectionNodeKind.Status, id, label: localize('nyala.connections.disconnected', 'Not connected'), description: state.profile.target.path, profileId: state.profile.profileId, icon: Codicon.plug };
	}
}

/** Column rows of one object, from `metadata.describe`. */
export function columnRows(profileId: string, objectRowId: string, columns: readonly { readonly ordinal: number; readonly name: string; readonly nativeType: string; readonly nullable: boolean; readonly primaryKey?: boolean }[]): INyalaConnectionNode[] {
	return columns.map(column => ({
		kind: NyalaConnectionNodeKind.Column,
		id: `${objectRowId}:${encodeURIComponent(column.name)}`,
		label: column.name,
		description: column.primaryKey
			? localize('nyala.connections.primaryKey', '{0}, primary key', column.nativeType)
			: column.nullable ? column.nativeType : localize('nyala.connections.notNull', '{0}, not null', column.nativeType),
		profileId,
		icon: column.primaryKey ? Codicon.key : Codicon.symbolField,
	}));
}

/** The handle a profile currently holds, if it is still connected. */
export function handleOf(service: INyalaConnectionService, profileId: string | undefined): INyalaConnectionHandle | undefined {
	return profileId === undefined ? undefined : service.connections.find(state => state.profile.profileId === profileId)?.handle;
}

/**
 * The tree's rows. Expanding a table asks the service for its columns, which validates the
 * session identity against the current runtime generation before anything is sent
 * (`nyalaConnectionService.ts`). A load failure becomes a visible row instead of a broken twistie.
 */
export class NyalaConnectionsDataSource implements IAsyncDataSource<INyalaConnectionService, INyalaConnectionNode> {

	/** Refresh and reconnect replace only that profile's catalog. Never reuse a previous
	 * session's columns or re-describe a different profile just because this tree changed. */
	private readonly columns = new WeakMap<INyalaCatalog, Map<string, INyalaConnectionNode[]>>();
	private readonly pages = new WeakMap<INyalaCatalog, Map<NyalaConnectionGroup, IGroupPages>>();

	hasChildren(element: INyalaConnectionService | INyalaConnectionNode): boolean {
		if (!isNode(element)) {
			return true;
		}
		switch (element.kind) {
			case NyalaConnectionNodeKind.Profile:
			case NyalaConnectionNodeKind.Group:
				return true;
			case NyalaConnectionNodeKind.Object:
				return element.group !== 'indexes';
			default:
				return false;
		}
	}

	async getChildren(element: INyalaConnectionService | INyalaConnectionNode): Promise<INyalaConnectionNode[]> {
		if (!isNode(element)) {
			return element.connections.map(state => ({
				kind: NyalaConnectionNodeKind.Profile,
				id: state.profile.profileId,
				label: state.profile.displayName || state.profile.target.path.split(/[\\/]/).pop() || state.profile.target.path,
				description: state.profile.target.path,
				profileId: state.profile.profileId,
				icon: Codicon.database,
			}));
		}
		switch (element.kind) {
			case NyalaConnectionNodeKind.Profile: {
				const state = this.stateOf(element);
				if (!state || state.status !== 'connected' || !state.handle) {
					return [statusRow(state ?? detachedState(element))];
				}
				return GROUPS.map(({ group, label, icon }) => ({
					kind: NyalaConnectionNodeKind.Group,
					id: `${element.id}:${group}`,
					label: label(),
					profileId: element.profileId,
					group,
					icon,
				}));
			}
			case NyalaConnectionNodeKind.Group:
				return this.objectsOf(element);
			case NyalaConnectionNodeKind.Object:
				return this.columnsOf(element);
			default:
				return [];
		}
	}

	private objectRow(profileId: string, group: NyalaConnectionGroup, name: string): INyalaConnectionNode {
		return {
			kind: NyalaConnectionNodeKind.Object,
			id: `${profileId}:${group}:${encodeURIComponent(name)}`,
			label: name, profileId, group, objectName: name,
			icon: group === 'indexes' ? Codicon.listSelection : Codicon.symbolField,
		};
	}

	private async objectsOf({ profileId, group }: INyalaConnectionNode): Promise<INyalaConnectionNode[]> {
		if (!profileId || !group) {
			return [];
		}
		const catalog = this.service.catalog(profileId);
		if (!catalog) {
			return [];
		}
		if (!catalog.partial) {
			return catalog[group].map(name => this.objectRow(profileId, group, name));
		}
		const handle = handleOf(this.service, profileId);
		if (!handle) {
			return [];
		}
		let groups = this.pages.get(catalog);
		if (!groups) {
			groups = new Map();
			this.pages.set(catalog, groups);
		}
		let pages = groups.get(group);
		if (!pages) {
			pages = { objects: new Map() };
			groups.set(group, pages);
			pages.pending = this.readPage(handle, catalog, group, pages);
		}
		await pages.pending;
		if (this.service.catalog(profileId) !== catalog) {
			return [];
		}
		const rows = [...pages.objects.values()];
		if (pages.more) {
			rows.push(pages.more);
		}
		return rows;
	}

	async loadMore(row: INyalaConnectionNode): Promise<void> {
		const { profileId, group } = row;
		const catalog = profileId && this.service.catalog(profileId);
		const handle = handleOf(this.service, profileId);
		if (!catalog || !handle || !group) {
			return;
		}
		const pages = this.pages.get(catalog)?.get(group);
		if (pages?.more === row) {
			pages.pending ??= this.readPage(handle, catalog, group, pages);
			await pages.pending;
		}
	}

	private async readPage(handle: INyalaConnectionHandle, catalog: INyalaCatalog, group: NyalaConnectionGroup, pages: IGroupPages): Promise<void> {
		const { profileId } = handle;
		const kind = objectKinds[group];
		let failed = false;
		try {
			const page = await this.service.listObjects(handle, [kind], pages.cursor);
			if (this.service.catalog(profileId) !== catalog || handleOf(this.service, profileId) !== handle) {
				return;
			}
			if (page.objects.some(object => object.kind !== kind) || (page.hasMore && (!page.nextCursor || page.nextCursor === pages.cursor || !page.objects.length))) {
				throw new Error('Invalid metadata page');
			}
			for (const { name } of page.objects) {
				if (!pages.objects.has(name)) {
					pages.objects.set(name, this.objectRow(profileId, group, name));
				}
			}
			pages.cursor = page.hasMore ? page.nextCursor ?? undefined : undefined;
		} catch {
			failed = true;
		} finally {
			pages.pending = undefined;
		}
		pages.more = failed || pages.cursor ? {
			kind: NyalaConnectionNodeKind.LoadMore,
			id: `${profileId}:${group}:@more`,
			profileId, group,
			get label() {
				if (pages.pending) {
					return localize('nyala.connections.loadingMore', "Loading…");
				}
				return failed ? localize('nyala.connections.retryPage', "Retry Loading Objects") : localize('nyala.connections.more', "Load More…");
			},
			icon: failed ? Codicon.refresh : Codicon.ellipsis,
		} : undefined;
	}

	private async columnsOf(element: INyalaConnectionNode): Promise<INyalaConnectionNode[]> {
		const profileId = element.profileId;
		const catalog = profileId && this.service?.catalog(profileId);
		const handle = catalog && handleOf(this.service, profileId);
		if (!catalog || !handle || !element.objectName) {
			return [];
		}
		let cache = this.columns.get(catalog);
		if (!cache) {
			cache = new Map();
			this.columns.set(catalog, cache);
		}
		const loaded = cache.get(element.id);
		if (loaded) {
			return loaded;
		}

		let rows: INyalaConnectionNode[];
		try {
			const described = await this.service.describe(handle, { name: element.objectName });
			rows = columnRows(handle.profileId, element.id, described.columns);
		} catch (error) {
			rows = [this.errorRow(element, error instanceof Error ? error.message : String(error))];
		}
		if (this.service.catalog(handle.profileId) !== catalog) {
			return [];
		}
		cache.set(element.id, rows);
		return rows;
	}

	private errorRow(element: INyalaConnectionNode, detail: string): INyalaConnectionNode {
		return { kind: NyalaConnectionNodeKind.Status, id: `${element.id}:error`, label: localize('nyala.connections.columnsFailed', 'Could not load columns'), description: detail, profileId: element.profileId, icon: Codicon.error };
	}

	/** The service is the tree's input; every row resolves its profile through it. */
	private service!: INyalaConnectionService;

	/** Binds the live service before the tree asks for its first row. */
	attach(service: INyalaConnectionService): void {
		this.service = service;
	}

	private stateOf(element: INyalaConnectionNode): INyalaConnectionState | undefined {
		return this.service?.connections.find(state => state.profile.profileId === element.profileId);
	}
}

/** A profile the service no longer lists still renders as detached rather than vanishing. */
function detachedState(element: INyalaConnectionNode): INyalaConnectionState {
	return {
		profile: { profileId: element.profileId ?? '', displayName: element.label, target: { driver: 'sqlite', path: element.description ?? '', readOnly: true } },
		status: 'disconnected',
	};
}

function isNode(value: INyalaConnectionService | INyalaConnectionNode): value is INyalaConnectionNode {
	return typeof (value as INyalaConnectionNode).kind === 'number';
}

export class NyalaConnectionDelegate implements IListVirtualDelegate<INyalaConnectionNode> {
	static readonly ROW_HEIGHT = 22;

	getHeight(): number {
		return NyalaConnectionDelegate.ROW_HEIGHT;
	}
	getTemplateId(): string {
		return NyalaConnectionRenderer.TEMPLATE_ID;
	}
}

interface INyalaConnectionTemplate {
	readonly label: IconLabel;
}

export class NyalaConnectionRenderer implements ITreeRenderer<INyalaConnectionNode, void, INyalaConnectionTemplate> {

	static readonly TEMPLATE_ID = 'nyala.connection.renderer';

	readonly templateId = NyalaConnectionRenderer.TEMPLATE_ID;

	renderTemplate(container: HTMLElement): INyalaConnectionTemplate {
		return { label: new IconLabel(container, { supportHighlights: true, supportIcons: true }) };
	}

	renderElement(node: ITreeNode<INyalaConnectionNode, void>, _index: number, template: INyalaConnectionTemplate): void {
		template.label.setLabel(node.element.label, node.element.description, { iconPath: node.element.icon, supportIcons: true });
	}

	disposeTemplate(template: INyalaConnectionTemplate): void {
		template.label.dispose();
	}
}

export class NyalaConnectionIdentityProvider implements IIdentityProvider<INyalaConnectionNode> {
	getId(element: INyalaConnectionNode): string {
		return element.id;
	}
}
