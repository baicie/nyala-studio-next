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
import { INyalaMetadataDescribeResultDetails } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaFavorite, INyalaObjectLocation } from '../common/nyalaCatalog.js';
import { asRuntimeError } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeRequest.js';
import { connectionTargetDescription, connectionTargetLabel, INyalaCatalog, INyalaConnectionHandle, INyalaConnectionService, INyalaConnectionState } from '../common/nyalaConnectionService.js';

export const enum NyalaConnectionNodeKind {
	Profile,
	Status,
	Group,
	Object,
	Column,
	LoadMore,
	Schema,
	Folder,
	Favorites,
	Details,
	Definition,
}

export type NyalaConnectionGroup = 'tables' | 'views' | 'indexes';

const objectKinds = { tables: 'table', views: 'view', indexes: 'index' } as const;

interface IGroupPages {
	readonly parent: INyalaConnectionNode;
	readonly objects: Map<string, INyalaConnectionNode>;
	readonly filter?: string;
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
	readonly schema?: string;
	readonly objectName?: string;
	readonly icon?: ThemeIcon;
	readonly children?: readonly INyalaConnectionNode[];
}

const GROUPS: readonly { readonly group: NyalaConnectionGroup; readonly label: () => string; readonly icon: ThemeIcon }[] = [
	{ group: 'tables', label: () => localize('nyala.connections.tables', 'Tables'), icon: Codicon.table },
	{ group: 'views', label: () => localize('nyala.connections.views', 'Views'), icon: Codicon.eye },
	{ group: 'indexes', label: () => localize('nyala.connections.indexes', 'Indexes'), icon: Codicon.listSelection },
];

export function favoriteForRow(row: INyalaConnectionNode): INyalaFavorite | undefined {
	if (row.kind !== NyalaConnectionNodeKind.Object || !row.group || !row.objectName) {
		return undefined;
	}
	return { kind: objectKinds[row.group], name: row.objectName, schema: row.schema };
}

export function locationForRow(service: INyalaConnectionService, row: INyalaConnectionNode): INyalaObjectLocation | undefined {
	const object = favoriteForRow(row);
	const handle = handleOf(service, row.profileId);
	if (!object || object.kind === 'index' || !handle) {
		return undefined;
	}
	return { handle, kind: object.kind, name: object.name, schema: object.schema };
}

function profiles(connections: readonly INyalaConnectionState[]): INyalaConnectionNode[] {
	return connections.map(({ profile }) => ({
		kind: NyalaConnectionNodeKind.Profile,
		id: profile.profileId,
		label: profile.displayName || connectionTargetLabel(profile.target),
		description: connectionTargetDescription(profile.target),
		profileId: profile.profileId,
		icon: Codicon.database,
	}));
}

function rootRows(connections: readonly INyalaConnectionState[]): INyalaConnectionNode[] {
	const groups = new Set(connections.map(({ profile }) => profile.group).filter(group => typeof group === 'string'));
	const folders = [...groups].sort().map(label => ({
		kind: NyalaConnectionNodeKind.Folder,
		id: '@folder-' + encodeURIComponent(label),
		label, icon: Codicon.folder,
	}));
	return [...folders, ...profiles(connections.filter(({ profile }) => !profile.group))];
}

/** Keep column identities unchanged when the server adds constraints or indexes. */
function detailRows(parent: INyalaConnectionNode, details: INyalaMetadataDescribeResultDetails): INyalaConnectionNode[] {
	const rows: INyalaConnectionNode[] = [];
	const add = (id: string, label: string, icon: ThemeIcon, items: readonly { readonly name: string; readonly definition: string }[]) => {
		if (items.length) {
			rows.push({
				kind: NyalaConnectionNodeKind.Details, id, label, icon, profileId: parent.profileId,
				children: items.map((item, index) => ({
					kind: NyalaConnectionNodeKind.Definition,
					id: id + ':' + index, label: item.name, description: item.definition.slice(0, 256),
					profileId: parent.profileId, icon,
				})),
			});
		}
	};
	add(parent.id + ':@constraints', localize('nyala.connections.constraints', "Keys and Constraints"), Codicon.key, details.constraints);
	add(parent.id + ':@indexes', localize('nyala.connections.tableIndexes', "Table Indexes"), Codicon.listSelection, details.indexes);
	return rows;
}

/** The one row a profile has while it is not connected: what happened and what to do next. */
function statusRow(state: INyalaConnectionState): INyalaConnectionNode {
	const id = `${state.profile.profileId}:status`;
	const description = connectionTargetDescription(state.profile.target);
	const detail = state.error ? (hasKey(state.error, { data: true }) ? state.error.data.safeDetail ?? state.error.message : state.error.message) : '';
	switch (state.status) {
		case 'testing':
			return { kind: NyalaConnectionNodeKind.Status, id, label: localize('nyala.connections.testing', 'Testing connection...'), description, profileId: state.profile.profileId, icon: Codicon.loading };
		case 'connecting':
			return { kind: NyalaConnectionNodeKind.Status, id, label: localize('nyala.connections.connecting', 'Connecting...'), description, profileId: state.profile.profileId, icon: Codicon.loading };
		case 'lost':
			return { kind: NyalaConnectionNodeKind.Status, id, label: localize('nyala.connections.lost', 'Connection lost'), description: detail || localize('nyala.connections.lost.hint', 'The runtime restarted; connect again.'), profileId: state.profile.profileId, icon: Codicon.warning };
		case 'error':
			return { kind: NyalaConnectionNodeKind.Status, id, label: localize('nyala.connections.failed', 'Connection failed'), description: detail, profileId: state.profile.profileId, icon: Codicon.error };
		default:
			return { kind: NyalaConnectionNodeKind.Status, id, label: localize('nyala.connections.disconnected', 'Not connected'), description, profileId: state.profile.profileId, icon: Codicon.plug };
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
	private readonly filters = new Map<string, string>();
	private readonly columns = new WeakMap<INyalaCatalog, Map<string, INyalaConnectionNode[]>>();
	private readonly pages = new WeakMap<INyalaCatalog, Map<string, IGroupPages>>();

	getFilter(row: INyalaConnectionNode): string | undefined {
		return this.filters.get(row.id);
	}

	setFilter(row: INyalaConnectionNode, filter: string): void {
		if (row.kind !== NyalaConnectionNodeKind.Group || !row.profileId) {
			return;
		}
		if (filter) {
			this.filters.set(row.id, filter);
		} else {
			this.filters.delete(row.id);
		}
		const catalog = this.service.catalog(row.profileId);
		if (catalog) {
			this.pages.get(catalog)?.delete(row.id + ':@more');
		}
	}

	hasChildren(element: INyalaConnectionService | INyalaConnectionNode): boolean {
		if (!isNode(element)) {
			return true;
		}
		switch (element.kind) {
			case NyalaConnectionNodeKind.Folder:
			case NyalaConnectionNodeKind.Favorites:
			case NyalaConnectionNodeKind.Details:
			case NyalaConnectionNodeKind.Profile:
			case NyalaConnectionNodeKind.Schema:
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
			return rootRows(element.connections);
		}
		switch (element.kind) {
			case NyalaConnectionNodeKind.Folder:
				return profiles(this.service.connections.filter(({ profile }) => profile.group === element.label));
			case NyalaConnectionNodeKind.Details:
				return [...element.children ?? []];
			case NyalaConnectionNodeKind.Favorites:
				return (this.stateOf(element)?.profile.favorites ?? []).map(({ kind, name, schema }) => ({
					kind: NyalaConnectionNodeKind.Object,
					id: element.id + ':' + encodeURIComponent(JSON.stringify([kind, schema, name])),
					label: name, description: schema, profileId: element.profileId, schema, objectName: name,
					group: kind === 'table' ? 'tables' : kind === 'view' ? 'views' : 'indexes', icon: Codicon.starFull,
				}));
			case NyalaConnectionNodeKind.Profile: {
				const state = this.stateOf(element);
				if (!state || state.status !== 'connected' || !state.handle) {
					return [statusRow(state ?? detachedState(element))];
				}
				const groups = state.profile.target.driver === 'sqlite' ? this.groups(element) : await this.objectsOf(element);
				if (state.profile.favorites?.length) {
					groups.unshift({
						kind: NyalaConnectionNodeKind.Favorites, id: element.id + ':@favorites',
						label: localize('nyala.connections.favorites', "Favorites"), profileId: element.profileId, icon: Codicon.starFull,
					});
				}
				return groups;
			}
			case NyalaConnectionNodeKind.Schema:
				return this.groups(element);
			case NyalaConnectionNodeKind.Group:
				return this.objectsOf(element);
			case NyalaConnectionNodeKind.Object:
				return this.columnsOf(element);
			default:
				return [];
		}
	}

	private groups(element: INyalaConnectionNode): INyalaConnectionNode[] {
		const filters = this.filters;
		return GROUPS.map(({ group, label, icon }) => ({
			kind: NyalaConnectionNodeKind.Group,
			id: `${element.id}:${group}`,
			label: label(),
			get description() {
				return filters.get(`${element.id}:${group}`);
			},
			profileId: element.profileId,
			schema: element.schema,
			group,
			icon,
		}));
	}

	private objectRow(parent: INyalaConnectionNode, name: string): INyalaConnectionNode {
		const { group, profileId, schema } = parent;
		if (!group) {
			return {
				kind: NyalaConnectionNodeKind.Schema,
				id: `${parent.id}:@schema-${encodeURIComponent(name)}`,
				label: name, profileId, schema: name, icon: Codicon.symbolNamespace,
				description: localize('nyala.connections.permissions', "Filtered by permissions"),
			};
		}
		return {
			kind: NyalaConnectionNodeKind.Object,
			id: `${parent.id}:${encodeURIComponent(name)}`,
			label: name, profileId, group, schema, objectName: name,
			icon: group === 'indexes' ? Codicon.listSelection : Codicon.symbolField,
		};
	}

	private async objectsOf(parent: INyalaConnectionNode): Promise<INyalaConnectionNode[]> {
		const { profileId, group, schema } = parent;
		if (!profileId) {
			return [];
		}
		const catalog = this.service.catalog(profileId);
		if (!catalog) {
			return [];
		}
		const filter = this.getFilter(parent);
		if (group && !filter && !schema && !catalog.partial) {
			return catalog[group].map(name => this.objectRow(parent, name));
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
		const key = `${parent.id}:@more`;
		let pages = groups.get(key);
		if (!pages) {
			pages = { parent, objects: new Map(), filter };
			groups.set(key, pages);
			if (group) {
				pages.pending = this.readPage(handle, catalog, pages);
			} else {
				// The initial catalog is already the first schema page.
				for (const name of catalog.schemas ?? []) {
					pages.objects.set(name, this.objectRow(parent, name));
				}
				pages.cursor = catalog.schemaCursor;
				this.updateMoreRow(pages, false);
			}
		}
		await pages.pending;
		if (this.service.catalog(profileId) !== catalog || groups.get(key) !== pages) {
			return [];
		}
		const rows = [...pages.objects.values()];
		if (pages.more) {
			rows.push(pages.more);
		}
		if (!rows.length && (catalog.schemas || filter)) {
			const mysql = this.stateOf(parent)?.profile.target.driver === 'mysql';
			rows.push({
				kind: NyalaConnectionNodeKind.Status, id: parent.id + ':@empty', profileId,
				label: filter ? localize('nyala.connections.noMatches', "No matches for \u201c{0}\u201d", filter)
					: group ? localize('nyala.connections.noVisibleObjects', "No objects visible to this role")
						: mysql ? localize('nyala.connections.noVisibleDatabases', "No databases visible to this account")
							: localize('nyala.connections.noVisibleSchemas', "No schemas visible to this role"),
				icon: Codicon.info,
			});
		}
		return rows;
	}

	async loadMore(row: INyalaConnectionNode): Promise<void> {
		const { profileId } = row;
		const catalog = profileId && this.service.catalog(profileId);
		const handle = handleOf(this.service, profileId);
		if (!catalog || !handle) {
			return;
		}
		const pages = this.pages.get(catalog)?.get(row.id);
		if (pages?.more === row) {
			pages.pending ??= this.readPage(handle, catalog, pages);
			await pages.pending;
		}
	}

	private async readPage(handle: INyalaConnectionHandle, catalog: INyalaCatalog, pages: IGroupPages): Promise<void> {
		const { profileId } = handle;
		const { group, schema } = pages.parent;
		const kind = group ? objectKinds[group] : 'schema';
		let failed = false;
		try {
			const page = await this.service.listObjects(handle, [kind], pages.cursor, schema, pages.filter);
			if (this.service.catalog(profileId) !== catalog || handleOf(this.service, profileId) !== handle) {
				return;
			}
			if (page.objects.some(object => object.kind !== kind || (schema !== undefined && object.schema !== schema)) || (page.hasMore && (!page.nextCursor || page.nextCursor === pages.cursor || !page.objects.length))) {
				throw new Error('Invalid metadata page');
			}
			for (const { name } of page.objects) {
				if (!pages.objects.has(name)) {
					pages.objects.set(name, this.objectRow(pages.parent, name));
				}
			}
			pages.cursor = page.hasMore ? page.nextCursor ?? undefined : undefined;
		} catch {
			failed = true;
		} finally {
			pages.pending = undefined;
		}
		this.updateMoreRow(pages, failed);
	}

	private updateMoreRow(pages: IGroupPages, failed: boolean): void {
		const { id, profileId, group, schema } = pages.parent;
		pages.more = failed || pages.cursor ? {
			kind: NyalaConnectionNodeKind.LoadMore,
			id: `${id}:@more`,
			profileId, group, schema,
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
			const described = await this.service.describe(handle, { name: element.objectName, ...(element.schema !== undefined ? { schema: element.schema } : {}) }, true);
			rows = columnRows(handle.profileId, element.id, described.columns);
			if (described.details) {
				rows.push(...detailRows(element, described.details));
			}
		} catch (error) {
			const structured = asRuntimeError(error);
			rows = [this.errorRow(element, structured?.data.safeDetail ?? structured?.message ?? (error instanceof Error ? error.message : String(error)))];
		}
		if (this.service.catalog(handle.profileId) !== catalog) {
			return [];
		}
		if (cache.size >= 100) {
			const oldest = cache.keys().next();
			if (!oldest.done) {
				cache.delete(oldest.value);
			}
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
		return { label: new IconLabel(container, { supportHighlights: true, supportIcons: false }) };
	}

	renderElement(node: ITreeNode<INyalaConnectionNode, void>, _index: number, template: INyalaConnectionTemplate): void {
		template.label.setLabel(node.element.label, node.element.description, { iconPath: node.element.icon, supportIcons: false });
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
