/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { AsyncDataTree } from '../../../../../base/browser/ui/tree/asyncDataTree.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { hasKey } from '../../../../../base/common/types.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { INyalaConnectionService } from '../common/nyalaConnectionService.js';
import { INyalaConnectionNode, NyalaConnectionDelegate, NyalaConnectionNodeKind } from './nyalaConnectionsTree.js';

const storageKey = 'nyala.connections.tree.v1';
const rowHeight = NyalaConnectionDelegate.ROW_HEIGHT;

interface IScrollPosition {
	readonly id: string;
	readonly offset: number;
}

type ConnectionsTree = AsyncDataTree<INyalaConnectionService, INyalaConnectionNode>;

/** A disconnected profile temporarily replaces its children with a status row. Keep
 * descendant IDs until the profile is connected and the catalog is available again. */
export class NyalaConnectionsTreeState extends Disposable {
	private readonly expanded = new Set<string>();
	private selection: string | undefined;
	private pendingScroll: IScrollPosition | undefined;

	constructor(private readonly storage: IStorageService) {
		super();
		try {
			const saved = storage.getObject<{ expanded?: unknown; selection?: unknown; scroll?: IScrollPosition }>(storageKey, StorageScope.WORKSPACE);
			if (Array.isArray(saved?.expanded)) {
				for (const id of saved.expanded) {
					if (typeof id === 'string') {
						this.expanded.add(id);
					}
				}
			}
			this.selection = typeof saved?.selection === 'string' ? saved.selection : undefined;
			const scroll = saved?.scroll;
			if (scroll && typeof scroll.id === 'string' && Number.isFinite(scroll.offset) && scroll.offset >= 0 && scroll.offset < rowHeight) {
				this.pendingScroll = { id: scroll.id, offset: scroll.offset };
			}
		} catch {
			// Corrupt local layout data must not prevent the Connections view from opening.
		}
	}

	isExpanded(row: INyalaConnectionNode): boolean {
		return this.expanded.has(row.id);
	}

	track(tree: ConnectionsTree): void {
		this._register(tree.onDidChangeCollapseState(({ node }) => {
			const row = node.element?.element;
			if (row && hasKey(row, { kind: true })) {
				if (node.collapsed) {
					this.expanded.delete(row.id);
				} else {
					this.expanded.add(row.id);
				}
			}
		}));
		this._register(tree.onDidChangeSelection(({ elements, browserEvent }) => {
			const row = elements[0];
			if (!row || row.kind === NyalaConnectionNodeKind.Status || row.kind === NyalaConnectionNodeKind.LoadMore) {
				return;
			}
			// Choosing Connect in a profile's context menu temporarily selects the parent.
			if (row.kind === NyalaConnectionNodeKind.Profile && this.selection?.startsWith(row.id + ':') &&
				(!browserEvent || !tree.getInput()?.catalog(row.id))) {
				return;
			}
			this.selection = row.id;
		}));
		this._register(tree.onDidScroll(event => {
			if (event.scrollTopChanged && !event.scrollHeightChanged && !event.heightChanged) {
				this.pendingScroll = undefined;
			}
		}));
		this._register(this.storage.onWillSaveState(() => this.save(tree)));
	}

	/** Capture a row and pixel offset instead of a global scrollTop. A second database
	 * may still be offline and the catalog can have new rows above the viewport. */
	private position(tree: ConnectionsTree): IScrollPosition | undefined {
		const top = tree.scrollTop;
		if (top <= 0) {
			return undefined;
		}
		const rows = tree.navigate();
		let row = rows.first();
		for (let index = Math.floor(top / rowHeight); index > 0 && row; index--) {
			row = rows.next();
		}
		return row && row.kind !== NyalaConnectionNodeKind.Status && row.kind !== NyalaConnectionNodeKind.LoadMore ? { id: row.id, offset: top % rowHeight } : undefined;
	}

	beforeRefresh(tree: ConnectionsTree): void {
		this.pendingScroll ??= this.position(tree);
	}

	restore(tree: ConnectionsTree, firstNew?: INyalaConnectionNode): void {
		if (!firstNew && !this.selection && !this.pendingScroll && !this.expanded.size) {
			return;
		}

		// Paging should not send focus back to a previously selected object.
		// Only a saved object or column in the appended page takes precedence.
		let target = firstNew;
		const groupPrefix = firstNew?.id.slice(0, firstNew.id.lastIndexOf(':') + 1);
		// Walk the already materialized rows only. An absent child is authoritative
		// only when its parent has loaded successfully and is still expanded.
		const visible = new Set<string>();
		const loaded = new Set<string>();
		const rows = tree.navigate();
		let top = 0;
		for (let row = rows.first(); row; row = rows.next(), top += rowHeight) {
			if (row.kind === NyalaConnectionNodeKind.Status || row.kind === NyalaConnectionNodeKind.LoadMore) {
				loaded.delete(row.id.slice(0, row.id.lastIndexOf(':')));
				continue;
			}
			visible.add(row.id);
			if (this.isExpanded(row)) {
				loaded.add(row.id);
			}
			if (row.id === this.selection && (!firstNew || (visible.has(firstNew.id) && groupPrefix && row.id.startsWith(groupPrefix)))) {
				target = row;
			}
			if (row.id === this.pendingScroll?.id && tree.renderHeight) {
				tree.scrollTop = top + this.pendingScroll.offset;
				this.pendingScroll = undefined;
			}
		}

		const missing = (id: string) => {
			while (!visible.has(id)) {
				const separator = id.lastIndexOf(':');
				if (separator < 0) {
					return true;
				}
				id = id.slice(0, separator);
				if (loaded.has(id)) {
					return true;
				}
			}
			return false;
		};
		for (const id of this.expanded) {
			if (missing(id)) {
				this.expanded.delete(id);
			}
		}
		if (this.selection && missing(this.selection)) {
			this.selection = undefined;
		}
		if (this.pendingScroll && missing(this.pendingScroll.id)) {
			this.pendingScroll = undefined;
		}
		if (target && (firstNew || tree.getSelection()[0]?.id !== target.id)) {
			// Do not overwrite a pending selection on a still-unloaded page.
			tree.setSelection(this.selection && !visible.has(this.selection) ? [] : [target]);
			tree.setFocus([target]);
			if (firstNew) {
				tree.reveal(target);
			}
		}
	}

	save(tree: ConnectionsTree): void {
		this.storage.store(storageKey, {
			expanded: [...this.expanded],
			selection: this.selection,
			scroll: this.pendingScroll ?? this.position(tree)
		}, StorageScope.WORKSPACE, StorageTarget.MACHINE);
	}
}
