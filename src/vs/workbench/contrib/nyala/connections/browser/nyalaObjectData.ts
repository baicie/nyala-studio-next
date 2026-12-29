/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, EventType } from '../../../../../base/browser/dom.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { InputBox } from '../../../../../base/browser/ui/inputbox/inputBox.js';
import { CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { CancellationError, isCancellationError } from '../../../../../base/common/errors.js';
import { Disposable, DisposableStore } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { INyalaMetadataDescribeResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { defaultButtonStyles, defaultInputBoxStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import { INyalaGridServices, NyalaResultsGrid } from '../../query/browser/nyalaResultsGrid.js';
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { INyalaQueryExecutionService } from '../../query/common/nyalaQueryExecutionService.js';
import type { INyalaQueryResultsState } from '../../query/common/nyalaQueryResultsService.js';
import { INyalaObjectLocation } from '../common/nyalaCatalog.js';
import type { INyalaCatalog } from '../common/nyalaConnectionService.js';
import { NyalaGridDraft } from '../common/nyalaGridDraft.js';
import { countObjectRows, loadObjectPage } from '../common/nyalaObjectPreview.js';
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
	private readonly first: Button;
	private readonly last: Button;
	private readonly count: Button;
	private readonly totalLabel: HTMLElement;
	private readonly size: HTMLSelectElement;
	private readonly row: InputBox;
	private readonly go: Button;
	private total: bigint | undefined;
	private stale = false;
	private pageSize: number;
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
		offsets?: readonly number[],
	) {
		super();
		this.offsets = offsets?.slice() ?? [0];
		this.pageSize = offsets && edits ? edits.pageSize : 100;
		this.keys = metadata.columns.filter(column => column.primaryKey).map(column => column.name);
		const view = append(parent, $('.nyala-object-content.nyala-object-page-view'));
		const bar = append(view, $('.nyala-object-toolbar'));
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
				if (this.page && !this.stale && !this.scope && !this.request && !this.panelOpen) {
					try {
						edits.start(NyalaGridDraft.create(location, metadata, this.page), this.offsets, undefined, this.pageSize);
					} catch (error) {
						this.status.textContent = error instanceof Error ? error.message : localize('nyala.edit.disabled', "This page is read-only.");
					}
				}
			});
			this.edit.element.classList.add('nyala-object-edit');

			const panel = append(parent, $('.nyala-object-import-container'));
			panel.hidden = true;
			this.importButton = objectButton(this._store, bar, localize('nyala.table.import', "Import Data..."), () => {
				if (!this.page || this.stale || this.scope || this.request || this.panelOpen || this._store.isDisposed) {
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
						edits.start(draft, this.offsets, catalog, this.pageSize);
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
		this.count = objectButton(this._store, bar, localize('nyala.preview.count', "Count Rows"), () => this.countRows());
		this.count.element.classList.add('nyala-object-count');
		this.count.setTitle(localize('nyala.preview.countTip', "Count all matching rows again. Counting large tables can take time."));
		this.totalLabel = append(bar, $('span.nyala-object-total', { role: 'status' }));

		const navigation = append(view, $('.nyala-object-toolbar.nyala-object-navigation'));
		this.first = objectButton(this._store, navigation, localize('nyala.preview.first', "First"), () => this.load(0));
		this.first.element.classList.add('nyala-object-first');
		this.previous = objectButton(this._store, navigation, localize('nyala.preview.previous', "Previous"), () => this.load('previous'));
		this.next = objectButton(this._store, navigation, localize('nyala.preview.next', "Next"), () => this.load('next'));
		this.last = objectButton(this._store, navigation, localize('nyala.preview.last', "Last"), () => {
			const last = this.lastOffset();
			if (last !== undefined) {
				void this.load(last);
			}
		});
		this.last.element.classList.add('nyala-object-last');
		this.last.setTitle(localize('nyala.preview.lastTip', "Count rows to locate the last batch."));
		const sizeLabel = append(navigation, $('label'));
		sizeLabel.textContent = localize('nyala.preview.size', "Rows per batch");
		this.size = append(sizeLabel, $<HTMLSelectElement>('select.nyala-object-size'));
		for (const value of [25, 50, 100]) {
			append(this.size, $('option', { value: String(value) }, String(value)));
		}
		this._register(addDisposableListener(this.size, EventType.CHANGE, () => {
			void this.load(this.offset, undefined, Number(this.size.value));
		}));
		const start = localize('nyala.preview.start', "Start at row");
		this.row = this._register(new InputBox(append(navigation, $('.nyala-object-row-input')), undefined, {
			ariaLabel: start, placeholder: start, inputBoxStyles: defaultInputBoxStyles,
		}));
		this.row.inputElement.classList.add('nyala-object-row');
		this.row.inputElement.autocomplete = 'off';
		this.row.inputElement.inputMode = 'numeric';
		this._register(addDisposableListener(this.row.inputElement, EventType.KEY_DOWN, event => {
			if (event.key === 'Enter' && !event.isComposing && !event.defaultPrevented) {
				event.preventDefault();
				event.stopPropagation();
				this.jump();
			}
		}));
		this.go = objectButton(this._store, navigation, localize('nyala.preview.go', "Go"), () => this.jump());
		this.go.element.classList.add('nyala-object-go');
		this.status = append(navigation, $('span.nyala-object-page', { role: 'status' }));
		this.hint = append(view, $('p.nyala-object-hint'));
		this.updateHint();
		this.grid = this._register(new NyalaResultsGrid(view, () => { }, text => clipboard.writeText(text), services));
		void this.load('current');
	}

	private updateHint(): void {
		if (this.stale) {
			this.hint.textContent = localize('nyala.preview.staleRows', "Rows changed. Reload the page or choose another position before editing or importing.");
			return;
		}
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

	private get offset(): number {
		return this.offsets.at(-1) ?? 0;
	}

	private lastOffset(): number | undefined {
		if (!this.total || this.total > BigInt(Number.MAX_SAFE_INTEGER)) {
			return undefined;
		}
		const offset = Math.floor((Number(this.total) - 1) / this.pageSize) * this.pageSize;
		return offset <= Number.MAX_SAFE_INTEGER - this.pageSize ? offset : undefined;
	}

	private jump(): void {
		if (!this.page || this.request || this.panelOpen || this._store.isDisposed) {
			return;
		}
		const text = this.row.value.trim();
		const row = Number(text);
		if (!/^[1-9]\d*$/.test(text) || !Number.isSafeInteger(row) || row - 1 > Number.MAX_SAFE_INTEGER - this.pageSize || (this.total !== undefined && BigInt(row) > this.total)) {
			this.status.textContent = localize('nyala.preview.invalidRow', "Invalid row number.");
			this.row.focus();
			return;
		}
		void this.load(row - 1);
	}

	private range(): string {
		return this.page?.rows.length
			? localize('nyala.preview.rows', "Rows {0}\u2013{1}", this.offset + 1, this.offset + this.page.rows.length)
			: localize('nyala.preview.none', "No rows");
	}

	private agreesWithCount(page: INyalaQueryResultsState, end: number, total: bigint): boolean {
		return page.hasMore ? BigInt(end) < total : BigInt(end) === total;
	}

	private async countRows(): Promise<void> {
		if (!this.page || this.request || this.panelOpen || this._store.isDisposed) {
			return;
		}
		const request = this.request = new CancellationTokenSource();
		this.total = undefined;
		this.status.textContent = localize('nyala.preview.counting', "Counting rows…");
		this.updateButtons();
		try {
			const total = await countObjectRows(this.contexts, this.executions, this.location, request.token, this.scope);
			if (this._store.isDisposed || request.token.isCancellationRequested) {
				throw new CancellationError();
			}
			this.total = total;
			const end = this.offset + this.page.rows.length;
			if (!this.agreesWithCount(this.page, end, total)) {
				this.stale = true;
				this.nextOffset = this.page.rows.length && BigInt(end) < total ? end : undefined;
				this.updateHint();
			}
			this.status.textContent = this.stale
				? localize('nyala.preview.reloadRows', "Reload to update the displayed rows.")
				: this.range();
		} catch (error) {
			this.showReadError(error);
		} finally {
			this.finish(request);
		}
	}

	private showReadError(error: unknown): void {
		if (!this._store.isDisposed) {
			this.status.textContent = isCancellationError(error) ? localize('nyala.preview.stopped', "Preview stopped")
				: error instanceof Error ? error.message : localize('nyala.preview.unreadable', "Could not read this page.");
		}
	}

	private finish(request: CancellationTokenSource): void {
		this.request = undefined;
		request.dispose();
		if (!this._store.isDisposed) {
			this.updateButtons();
		}
	}

	private updateButtons(): void {
		const idle = !this.request && !this.panelOpen;
		const ready = idle && !!this.page;
		this.totalLabel.textContent = this.total === undefined
			? localize('nyala.preview.notCounted', "Rows not counted")
			: this.scope?.filter.conditions.length
				? localize('nyala.preview.matching', "Matching rows: {0}", this.total.toString())
				: localize('nyala.preview.total', "Total rows: {0}", this.total.toString());
		this.count.enabled = ready;
		this.first.enabled = idle && this.offset > 0;
		this.last.enabled = ready && this.lastOffset() !== undefined;
		if (idle) {
			this.size.value = String(this.pageSize);
		}
		this.size.disabled = !ready;
		this.row.inputElement.readOnly = !ready;
		this.go.enabled = ready;
		this.previous.enabled = idle && this.offset > 0;
		this.next.enabled = idle && this.nextOffset !== undefined;
		this.refresh.enabled = idle;
		this.stop.enabled = !!this.request;
		this.filterButton.enabled = idle && !!this.page;
		this.clearButton.element.hidden = !this.scope;
		this.clearButton.enabled = idle && !!this.scope;
		if (this.edit && this.importButton) {
			this.edit.enabled = this.importButton.enabled = ready && !this.stale && !this.scope;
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
			this.finish(request);
		}
	}

	private async load(direction: 'previous' | 'next' | 'current' | 'first' | number, replacement?: INyalaFilterScope, size = this.pageSize): Promise<void> {
		const scope = direction === 'first' ? replacement : this.scope;
		const offset = typeof direction === 'number' ? direction
			: direction === 'first' ? 0
				: direction === 'next' ? this.nextOffset
					: direction === 'previous' ? this.offsets.at(-2) ?? Math.max(0, this.offset - size)
						: this.offset;
		if (this.request || this.panelOpen || offset === undefined || this._store.isDisposed) {
			return;
		}
		const request = this.request = new CancellationTokenSource();
		if (direction === 'current') {
			this.total = undefined;
		}
		// Keep the current rows and their scope together until the replacement has succeeded.
		this.status.textContent = localize('nyala.preview.loading', "Loading rows…");
		this.updateButtons();
		try {
			const page = await loadObjectPage(this.contexts, this.executions, this.location, this.keys, offset, request.token, scope, size);
			if (this._store.isDisposed || request.token.isCancellationRequested) {
				throw new CancellationError();
			}
			if (offset > 0 && !page.rows.length && this.page && direction !== 'current') {
				if (this.total !== undefined || direction === 'next' || offset <= this.offset) {
					this.stale = true;
					this.nextOffset = undefined;
					this.updateHint();
				}
				this.total = undefined;
				this.status.textContent = localize('nyala.preview.missingRow', "No row at this position. Count again or return to the first batch.");
				return;
			}
			const end = offset + page.rows.length;
			// A count is a separate read, not a snapshot shared with the page.
			if (direction === 'first' || (this.total !== undefined && !this.agreesWithCount(page, end, this.total))) {
				this.total = undefined;
			}
			this.grid.update({ ...page, hasMore: false }, this.location.name);
			this.page = page;
			this.stale = false;
			this.pageSize = size;
			if (direction === 'next') {
				// Keep exact back steps for short IPC frames, without an unbounded history.
				if (this.offsets.length >= 64) {
					this.offsets.shift();
				}
				this.offsets.push(offset);
			} else if (direction === 'previous' && this.offsets.length > 1) {
				this.offsets.pop();
			} else if (direction !== 'current') {
				this.offsets.splice(0, this.offsets.length, offset);
			}
			if (direction === 'first') {
				this.scope = scope;
			}
			this.updateHint();
			this.nextOffset = page.hasMore ? end : undefined;
			this.row.value = '';
			this.status.textContent = this.range();
		} catch (error) {
			this.showReadError(error);
		} finally {
			this.finish(request);
		}
	}

	override dispose(): void {
		this.request?.cancel();
		super.dispose();
	}
}
