/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, append } from '../../../../../base/browser/dom.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { CancellationError, isCancellationError } from '../../../../../base/common/errors.js';
import { Disposable, DisposableStore } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { INyalaMetadataDescribeResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { defaultButtonStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import { INyalaGridServices, NyalaResultsGrid } from '../../query/browser/nyalaResultsGrid.js';
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { INyalaQueryExecutionService } from '../../query/common/nyalaQueryExecutionService.js';
import type { INyalaQueryResultsState } from '../../query/common/nyalaQueryResultsService.js';
import { INyalaObjectLocation } from '../common/nyalaCatalog.js';
import type { INyalaCatalog } from '../common/nyalaConnectionService.js';
import { NyalaGridDraft } from '../common/nyalaGridDraft.js';
import { loadObjectPage } from '../common/nyalaObjectPreview.js';
import { INyalaFilterScope } from '../common/nyalaTableFilter.js';
import type { NyalaObjectEdits } from './nyalaObjectEdits.js';
import { NyalaTableExport } from './nyalaTableExport.js';
import { NyalaTableFilter } from './nyalaTableFilter.js';
import { NyalaTableImport } from './nyalaTableImport.js';

export function objectButton(store: DisposableStore, parent: HTMLElement, label: string, run: () => void): Button {
	const button = store.add(new Button(parent, { ...defaultButtonStyles, small: true, secondary: true }));
	button.label = label;
	store.add(button.onDidClick(run));
	return button;
}

/** A single visible frame. Remember only offsets for back navigation, never cursors or prior rows. */
export class NyalaObjectData extends Disposable {
	private readonly grid: NyalaResultsGrid;
	private readonly status: HTMLElement;
	private readonly previous: Button;
	private readonly next: Button;
	private readonly refresh: Button;
	private readonly stop: Button;
	private readonly edit: Button | undefined;
	private readonly importButton?: Button;
	private readonly exportButton?: Button;
	private readonly filterButton: Button;
	private readonly clearButton: Button;
	private readonly hint: HTMLElement;
	private scope: INyalaFilterScope | undefined;
	private panelOpen = false;
	private readonly keys: readonly string[];
	private readonly offsets: number[];
	private page: INyalaQueryResultsState | undefined;
	private nextOffset: number | undefined;
	private request: CancellationTokenSource | undefined;

	constructor(
		parent: HTMLElement,
		private readonly location: INyalaObjectLocation,
		metadata: INyalaMetadataDescribeResult,
		catalog: INyalaCatalog,
		instantiation: IInstantiationService,
		private readonly contexts: INyalaQueryContextService,
		private readonly executions: INyalaQueryExecutionService,
		clipboard: IClipboardService,
		services: INyalaGridServices,
		edits?: NyalaObjectEdits,
		offsets: readonly number[] = [0],
	) {
		super();
		this.offsets = offsets.slice();
		this.keys = metadata.columns.filter(column => column.primaryKey).map(column => column.name);
		const view = append(parent, $('.nyala-object-content.nyala-object-page-view'));
		const bar = append(view, $('.nyala-object-toolbar'));
		this.previous = objectButton(this._store, bar, localize('nyala.preview.previous', "Previous"), () => this.load('previous'));
		this.next = objectButton(this._store, bar, localize('nyala.preview.next', "Next"), () => this.load('next'));
		this.refresh = objectButton(this._store, bar, localize('nyala.preview.reload', "Reload Page"), () => this.load('current'));
		this.stop = objectButton(this._store, bar, localize('nyala.preview.stop', "Stop"), () => this.request?.cancel());
		this.filterButton = objectButton(this._store, bar, localize('nyala.table.filter', "Filter and Sort..."), () => {
			if (!this.page || this.request || this.panelOpen || this._store.isDisposed) {
				return;
			}
			this.panelOpen = true;
			view.hidden = true;
			const panel = append(parent, $('div'));
			const close = () => {
				this.panelOpen = false;
				this._store.delete(form);
				panel.remove();
				view.hidden = false;
				this.filterButton.focus();
			};
			const form: NyalaTableFilter = this._store.add(new NyalaTableFilter(panel, location, metadata, this.page.dialect ?? 'sqlite', this.scope?.filter, filter => {
				close();
				const scope = filter.conditions.length || filter.order.length ? { metadata, filter } : undefined;
				void this.load('first', scope);
			}, close));
		});
		this.filterButton.element.classList.add('nyala-object-filter');
		this.clearButton = objectButton(this._store, bar, localize('nyala.table.clear', "Clear Filters and Sorting"), () => {
			if (this.scope) {
				this.filterButton.focus();
				void this.load('first');
			}
		});
		this.clearButton.element.classList.add('nyala-object-filter-clear');
		if (edits && location.kind === 'table' && this.keys.length) {
			this.edit = objectButton(this._store, bar, localize('nyala.edit.begin', "Edit Page"), () => {
				if (this.page && !this.scope && !this.request && !this.panelOpen) {
					try {
						edits.start(NyalaGridDraft.create(location, metadata, this.page), this.offsets);
					} catch (error) {
						this.status.textContent = error instanceof Error ? error.message : localize('nyala.edit.disabled', "This page is read-only.");
					}
				}
			});
			this.edit.element.classList.add('nyala-object-edit');

			const panel = append(parent, $('.nyala-object-import-container'));
			panel.hidden = true;
			this.importButton = objectButton(this._store, bar, localize('nyala.table.import', "Import Data..."), () => {
				if (!this.page || this.scope || this.request || this.panelOpen || this._store.isDisposed) {
					return;
				}
				try {
					// Validate the visible schema without loading any existing rows into the insert draft.
					NyalaGridDraft.create(location, metadata, { ...this.page, rows: [] });
				} catch (error) {
					this.status.textContent = error instanceof Error ? error.message : localize('nyala.edit.disabled', "This page is read-only.");
					return;
				}
				this.panelOpen = true;
				view.hidden = true;
				const form: NyalaTableImport = this._store.add(instantiation.createInstance(NyalaTableImport, panel, location, metadata, this.page.dialect ?? 'sqlite', draft => {
					if (!this._store.isDisposed && this.panelOpen) {
						edits.start(draft, this.offsets, catalog);
					}
				}, () => {
					if (!this._store.isDisposed) {
						this.panelOpen = false;
						this._store.delete(form);
						view.hidden = false;
						this.importButton?.focus();
					}
				}));
				void form.open();
			});
			this.importButton.element.classList.add('nyala-object-import');
		}
		if (location.kind === 'table') {
			this.exportButton = objectButton(this._store, bar, localize('nyala.table.export', "Export Data..."), () => this.exportTable(instantiation));
			this.exportButton.element.classList.add('nyala-object-export');
		}
		this.status = append(bar, $('span.nyala-object-page', { role: 'status' }));
		this.hint = append(view, $('p.nyala-object-hint'));
		this.updateHint();
		this.grid = this._register(new NyalaResultsGrid(view, () => { }, text => clipboard.writeText(text), services));
		void this.load('current');
	}

	private updateHint(): void {
		const filter = this.scope?.filter;
		if (filter) {
			const summary = !filter.conditions.length
				? localize('nyala.table.sorted', "Sort columns ({0})", filter.order.length)
				: filter.match === 'all'
					? localize('nyala.table.all', "Match all ({0}) · Sort columns ({1})", filter.conditions.length, filter.order.length)
					: localize('nyala.table.any', "Match any ({0}) · Sort columns ({1})", filter.conditions.length, filter.order.length);
			this.hint.textContent = this.keys.length
				? localize('nyala.table.filtered', "{0}. Clear filters and sorting before editing or importing.", summary)
				: localize('nyala.table.noKey', "{0}. No primary key. Row order can change between pages.", summary);
		} else {
			this.hint.textContent = this.keys.length
				? localize('nyala.preview.keys', "Ordered by primary key. Changes between reads can move rows.")
				: localize('nyala.preview.unordered', "No primary key. Row order can change between pages.");
		}
	}

	private updateButtons(): void {
		const idle = !this.request && !this.panelOpen;
		this.previous.enabled = idle && this.offsets.length > 1;
		this.next.enabled = idle && this.nextOffset !== undefined;
		this.refresh.enabled = idle;
		this.stop.enabled = !!this.request;
		this.filterButton.enabled = idle && !!this.page;
		this.clearButton.element.hidden = !this.scope;
		this.clearButton.enabled = idle && !!this.scope;
		if (this.edit && this.importButton) {
			this.edit.enabled = this.importButton.enabled = idle && !!this.page && !this.scope;
		}
		if (this.exportButton) {
			this.exportButton.enabled = idle && !!this.page;
		}
	}

	private async exportTable(instantiation: IInstantiationService): Promise<void> {
		if (!this.page || this.request || this.panelOpen || this._store.isDisposed) {
			return;
		}
		const request = this.request = new CancellationTokenSource();
		this.updateButtons();
		try {
			const exporter = this._store.add(instantiation.createInstance(NyalaTableExport));
			try {
				await exporter.save(this.location, request.token, this.scope);
			} finally {
				this._store.delete(exporter);
			}
		} finally {
			this.request = undefined;
			request.dispose();
			if (!this._store.isDisposed) {
				this.updateButtons();
			}
		}
	}

	private async load(direction: 'previous' | 'next' | 'current' | 'first', replacement?: INyalaFilterScope): Promise<void> {
		const scope = direction === 'first' ? replacement : this.scope;
		const offset = direction === 'first' ? 0 : direction === 'next' ? this.nextOffset : this.offsets.at(direction === 'previous' ? -2 : -1);
		if (this.request || this.panelOpen || offset === undefined || this._store.isDisposed) {
			return;
		}
		const request = this.request = new CancellationTokenSource();
		// Keep the current rows and their scope together until the replacement has succeeded.
		this.status.textContent = localize('nyala.preview.loading', "Loading rows…");
		this.updateButtons();
		try {
			const page = await loadObjectPage(this.contexts, this.executions, this.location, this.keys, offset, request.token, scope);
			if (this._store.isDisposed || request.token.isCancellationRequested) {
				throw new CancellationError();
			}
			this.grid.update({ ...page, hasMore: false }, this.location.name);
			this.page = page;
			if (direction === 'first') {
				this.scope = scope;
				this.offsets.splice(0, this.offsets.length, 0);
				this.updateHint();
			} else if (direction === 'next') {
				this.offsets.push(offset);
			} else if (direction === 'previous') {
				this.offsets.pop();
			}
			this.nextOffset = page.hasMore ? offset + page.rows.length : undefined;
			this.status.textContent = page.rows.length
				? localize('nyala.preview.rows', "Rows {0}\u2013{1}", offset + 1, offset + page.rows.length)
				: localize('nyala.preview.none', "No rows");
		} catch (error) {
			if (!this._store.isDisposed) {
				this.status.textContent = isCancellationError(error) ? localize('nyala.preview.stopped', "Preview stopped")
					: error instanceof Error ? error.message : localize('nyala.preview.unreadable', "Could not read this page.");
			}
		} finally {
			request.dispose();
			this.request = undefined;
			if (!this._store.isDisposed) {
				this.updateButtons();
			}
		}
	}

	override dispose(): void {
		this.request?.cancel();
		super.dispose();
	}
}
