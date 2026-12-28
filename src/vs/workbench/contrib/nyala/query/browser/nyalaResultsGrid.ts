/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/nyalaResults.css';
import { $, addDisposableListener, AnimationFrameScheduler, append, clearNode, DisposableResizeObserver, EventType, getWindow, isHTMLElement } from '../../../../../base/browser/dom.js';
import { status } from '../../../../../base/browser/ui/aria/aria.js';
import { StandardMouseEvent } from '../../../../../base/browser/mouseEvent.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { Separator, SubmenuAction, toAction } from '../../../../../base/common/actions.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Emitter } from '../../../../../base/common/event.js';
import { defaultGenerator } from '../../../../../base/common/idGenerator.js';
import { clamp } from '../../../../../base/common/numbers.js';
import { Disposable, IDisposable, MutableDisposable, toDisposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import type { IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import type { INotificationService } from '../../../../../platform/notification/common/notification.js';
import type { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { defaultButtonStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import { NyalaGridInspector } from './nyalaGridInspector.js';
import { gridCellValue, gridSelectionText, INyalaGridFilter, INyalaGridSort, NyalaGridCopyFormat, projectGridWindow } from '../common/nyalaGridWindow.js';
import { cellText, INyalaGridPosition, INyalaGridSelection, isSelectionRetained, selectionText } from '../common/nyalaResultsSelection.js';
import { INyalaQueryResultsState, INyalaResultColumn, NYALA_MAX_CACHED_ROWS } from '../common/nyalaQueryResultsService.js';

const ROW_HEIGHT = 26;
const GUTTER = 74;
const MIN_WIDTH = 152;
const OVERSCAN = 5;
const MIN_CUSTOM_WIDTH = 72;
const MAX_WIDTH = 1200;

export interface INyalaGridServices {
	readonly contextMenus: IContextMenuService;
	readonly quickInput: IQuickInputService;
	readonly notifications: INotificationService;
}

/** The scrollbar covers the retained rows. Keep DOM nodes only for the viewport and a small margin. */
export class NyalaResultsGrid extends Disposable {
	private readonly scroller: HTMLElement;
	private readonly table: HTMLElement;
	private readonly header: HTMLElement;
	private readonly rendered = new Map<number, HTMLElement>();
	private state: INyalaQueryResultsState | undefined;
	private firstColumn = 0;
	private endColumn = 0;
	private scrollTop = 0;
	private jumpTo: number | undefined;

	private original: INyalaQueryResultsState | undefined;
	private title = '';
	private readonly windowInfo: HTMLElement;
	private readonly windowLabel: HTMLElement;
	private readonly inspector = this._register(new MutableDisposable<NyalaGridInspector>());
	private readonly input = this._register(new MutableDisposable<IDisposable>());
	private readonly filters = new Map<number, INyalaGridFilter>();
	private readonly hidden = new Set<number>();
	private readonly widths = new Map<number, number>();
	private pinned: number | undefined;
	private sort: INyalaGridSort | undefined;
	private rowNumbers: readonly number[] | undefined;
	private resizing: { ordinal: number; start: number; width: number } | undefined;
	private layout: { left: number; width: number }[] = [];
	private lastWidth = 0;
	private visibleColumns: number[] = [];
	private dragging = false;
	private readonly gridId = defaultGenerator.nextId();
	private selection: INyalaGridSelection | undefined;
	private readonly selectionChange = this._register(new Emitter<'selected' | 'cleared' | 'expired'>());
	readonly onDidChangeSelection = this.selectionChange.event;

	constructor(
		private readonly container: HTMLElement,
		private readonly loadMore: () => void,
		private readonly writeText: (text: string) => void,
		private readonly services?: INyalaGridServices,
	) {
		super();
		this.windowInfo = append(container, $('.nyala-grid-window'));
		this.windowInfo.hidden = true;
		this.windowLabel = append(this.windowInfo, $('span', { role: 'status' }));
		const reset = this._register(new Button(this.windowInfo, { ...defaultButtonStyles, secondary: true, small: true }));
		reset.label = localize('nyala.grid.reset', "Reset");
		this._register(reset.onDidClick(() => this.resetWindow()));
		this.scroller = append(container, $('.nyala-results-table-container', { tabindex: 0, role: 'grid', 'aria-readonly': true, 'aria-multiselectable': true }));
		this.table = append(this.scroller, $('.nyala-results-table', { role: 'presentation' }));
		this.header = append(this.table, $('.nyala-results-header', { role: 'row', 'aria-rowindex': 1 }));
		this.table.style.setProperty('--nyala-row-height', ROW_HEIGHT + 'px');
		this.table.style.setProperty('--nyala-gutter', GUTTER + 'px');

		this._register(addDisposableListener(this.scroller, EventType.MOUSE_DOWN, event => this.onMouse(event, true)));
		this._register(addDisposableListener(this.scroller, EventType.MOUSE_MOVE, event => this.onMouse(event, false)));
		this._register(addDisposableListener(this.scroller, EventType.CONTEXT_MENU, event => this.contextMenu(event)));
		this._register(addDisposableListener(this.scroller, EventType.DBLCLICK, event => {
			if (isHTMLElement(event.target) && event.target.closest('.nyala-results-cell')) {
				this.inspect();
			}
		}));
		this._register(addDisposableListener(this.header, EventType.CLICK, event => {
			const cell = isHTMLElement(event.target) && event.target.closest('.nyala-results-column');
			if (cell && cell === event.target) {
				const index = Number(cell.getAttribute('aria-colindex')) - 2;
				const column = this.state?.columns[index];
				if (column) {
					this.order(column.ordinal);
				}
			}
		}));
		this._register(addDisposableListener(getWindow(container), EventType.MOUSE_UP, () => {
			this.dragging = false;
			this.resizing = undefined;
		}));
		this._register(addDisposableListener(getWindow(container), EventType.MOUSE_MOVE, event => {
			if (this.resizing && event.buttons & 1) {
				event.preventDefault();
				this.resize(this.resizing.ordinal, this.resizing.width + event.clientX - this.resizing.start);
			}
		}));
		this._register(addDisposableListener(this.scroller, EventType.BLUR, () => this.dragging = false));
		this._register(addDisposableListener(this.scroller, EventType.KEY_DOWN, event => this.onKeyDown(event)));

		const frame = this._register(new AnimationFrameScheduler(this.scroller, () => this.render()));
		this._register(addDisposableListener(this.scroller, 'scroll', () => frame.schedule()));
		const resize = this._register(new DisposableResizeObserver('NyalaResultsGrid', () => frame.schedule(), getWindow(container)));
		this._register(resize.observe(this.scroller));
	}

	focus(): void {
		if (this.inspector.value) {
			this.inspector.value.focus();
		} else if (!this.scroller.hidden) {
			this.scroller.focus({ preventScroll: true });
		}
	}

	get hasSelection(): boolean {
		return !!this.selection;
	}

	copy(withHeaders: boolean): void {
		if (!this.state || !this.selection) {
			return;
		}
		const text = selectionText(this.state, this.selection, withHeaders);
		if (text === undefined) {
			this.setSelection(undefined, true);
			return;
		}
		this.writeText(text);
	}

	/** The same actions are available on the header, a result cell and the panel toolbar. */
	showActions(index = this.selection?.active.column ?? 0, mouse?: MouseEvent): void {
		const state = this.state;
		const column = state?.columns[index];
		if (!this.services || !state || !column || this.inspector.value) {
			return;
		}
		const { ordinal } = column;
		const selection = this.selection;
		const current = () => !this._store.isDisposed && this.state === state && this.selection === selection;
		const action = (id: string, label: string, run: () => void | Promise<void>, enabled = true) => toAction({
			id: 'nyala.grid.' + id, label, enabled,
			run: () => {
				if (current()) {
					return run();
				}
				return undefined;
			},
		});
		const pinned = ordinal === this.pinned;
		const actions = Separator.join(
			selection ? [action('inspect', localize('nyala.grid.inspect', "View Cell"), () => this.inspect())] : [],
			[
				action('ascending', localize('nyala.grid.ascending', "Sort Cached Rows Ascending"), () => this.order(ordinal, 'ascending')),
				action('descending', localize('nyala.grid.descending', "Sort Cached Rows Descending"), () => this.order(ordinal, 'descending')),
				action('filter', localize('nyala.grid.filter', "Filter Column..."), () => this.filter(column, current)),
				...(this.filters.has(ordinal) ? [action('removeFilter', localize('nyala.grid.removeFilter', "Clear Column Filter"), () => {
					this.filters.delete(ordinal);
					this.rebuild();
				})] : []),
				...(this.sort || this.filters.size ? [action('reset', localize('nyala.grid.resetView', "Clear Sorting and Filters"), () => this.resetWindow())] : []),
			],
			[
				action('pin', pinned ? localize('nyala.grid.unfreeze', "Unfreeze Column") : localize('nyala.grid.freeze', "Freeze Column"), () => {
					this.pinned = pinned ? undefined : ordinal;
					this.rebuild(true);
				}),
				action('hide', localize('nyala.grid.hide', "Hide Column"), () => {
					this.hidden.add(ordinal);
					if (pinned) {
						this.pinned = undefined;
					}
					this.rebuild(true);
				}, state.columns.length > 1),
				action('width', localize('nyala.grid.setWidth', "Set Column Width..."), () => this.setWidth(column, index, current)),
				action('restore', localize('nyala.grid.restore', "Restore All Columns"), () => {
					this.resetColumns();
					this.rebuild(true);
				}, !!this.hidden.size || this.pinned !== undefined || !!this.widths.size),
			],
			selection ? [
				action('copy', localize('nyala.grid.copy', "Copy"), () => this.copy(false)),
				new SubmenuAction('nyala.grid.copyAs', localize('nyala.grid.copyAs', "Copy As"), [
					action('sql', 'SQL', () => this.copyAs('sql')),
					action('json', 'JSON', () => this.copyAs('json')),
					action('csv', 'CSV', () => this.copyAs('csv')),
					action('markdown', 'Markdown', () => this.copyAs('markdown')),
				]),
			] : [],
		);
		const active = selection?.active;
		const cell = active && this.rendered.get(active.row)?.children.item(this.visibleColumns.indexOf(active.column) + 1);
		this.services.contextMenus.showContextMenu({
			getAnchor: () => mouse ? new StandardMouseEvent(getWindow(this.scroller), mouse) : isHTMLElement(cell) ? cell : this.header,
			getActions: () => actions,
			onHide: cancelled => { if (cancelled && current()) { this.focus(); } },
		});
	}

	private copyAs(format: NyalaGridCopyFormat): void {
		const text = this.state && this.selection && gridSelectionText(this.state, this.selection, format);
		if (text === undefined) {
			this.services?.notifications.warn(localize('nyala.grid.copyLimit', "Select a smaller, complete range with supported values. Copy As allows 20,000 cells and 2,097,152 characters. SQL is limited to 1 MiB."));
		} else {
			this.writeText(text);
		}
	}

	private inspect(): void {
		const active = this.selection?.active;
		const state = this.state;
		if (!active || !state || this.inspector.value) {
			return;
		}
		const column = state.columns[active.column];
		const cell = state.rows[active.row - state.rowOffset]?.[column.ordinal];
		if (!cell) {
			return;
		}
		const label = localize('nyala.grid.valueLabel', "Row {0} · {1} · {2}", (this.rowNumbers?.[active.row] ?? active.row) + 1, column.name, cell.type === 'bytes' ? 'Base64' : column.nativeType);
		this.scroller.hidden = this.windowInfo.hidden = true;
		this.inspector.value = new NyalaGridInspector(this.container, label, gridCellValue(cell), () => {
			this.inspector.clear();
			this.scroller.hidden = !this.state;
			this.windowInfo.hidden = !this.rowNumbers;
			this.focus();
			this.render();
		}, this.writeText);
	}

	private async filter(column: INyalaResultColumn, current: () => boolean): Promise<void> {
		if (!this.services) {
			return;
		}
		const title = localize('nyala.grid.filterTitle', "Filter Cached Rows by {0} (Column {1})", column.name, column.ordinal + 1);
		const operators: { label: string; operator: INyalaGridFilter['operator'] }[] = [
			{ label: localize('nyala.grid.contains', "Contains"), operator: 'contains' },
			{ label: localize('nyala.grid.equals', "Equals"), operator: 'equals' },
			{ label: localize('nyala.grid.greater', "Greater Than"), operator: 'greater' },
			{ label: localize('nyala.grid.less', "Less Than"), operator: 'less' },
			{ label: localize('nyala.grid.null', "Is NULL"), operator: 'null' },
			{ label: localize('nyala.grid.notNull', "Is Not NULL"), operator: 'notNull' },
		];
		const token = this.pendingInput();
		const choice = await this.services.quickInput.pick(operators, { title }, token);
		if (!choice || !current() || token.isCancellationRequested) {
			return;
		}
		const operator = choice.operator;
		const value = operator === 'null' || operator === 'notNull' ? '' : await this.services.quickInput.input({
			title, prompt: choice.label, value: this.filters.get(column.ordinal)?.value,
			validateInput: async text => text.length <= 256 ? undefined : localize('nyala.grid.filterLimit', "Use at most 256 characters."),
		}, token);
		if (value !== undefined && current() && !token.isCancellationRequested) {
			this.filters.set(column.ordinal, { operator, value });
			this.rebuild();
		}
	}

	private async setWidth(column: INyalaResultColumn, index: number, current: () => boolean): Promise<void> {
		const token = this.pendingInput();
		const value = await this.services?.quickInput.input({
			title: localize('nyala.grid.widthTitle', "Column Width for {0} in Pixels", column.name),
			value: String(Math.round(this.layout[index]?.width ?? MIN_WIDTH)),
			validateInput: async text => /^\d+$/.test(text) && +text >= MIN_CUSTOM_WIDTH && +text <= MAX_WIDTH ? undefined :
				localize('nyala.grid.widthRange', "Enter an integer from {0} to {1}.", MIN_CUSTOM_WIDTH, MAX_WIDTH),
		}, token);
		if (value && current() && !token.isCancellationRequested) {
			this.resize(column.ordinal, Number(value));
			this.focus();
		}
	}

	private pendingInput(): CancellationToken {
		const source = new CancellationTokenSource();
		this.input.value = toDisposable(() => source.dispose(true));
		return source.token;
	}

	private resize(ordinal: number, width: number): void {
		this.widths.set(ordinal, clamp(Math.round(width), MIN_CUSTOM_WIDTH, MAX_WIDTH));
		this.layout = [];
		this.render();
	}

	private order(ordinal: number, direction?: INyalaGridSort['direction']): void {
		if (!direction && this.sort?.ordinal === ordinal) {
			this.sort = this.sort.direction === 'ascending' ? { ordinal, direction: 'descending' } : undefined;
		} else {
			this.sort = { ordinal, direction: direction ?? 'ascending' };
		}
		this.rebuild();
	}

	private resetWindow(): void {
		this.sort = undefined;
		this.filters.clear();
		this.rebuild();
	}

	private resetColumns(): void {
		this.pinned = undefined;
		this.hidden.clear();
		this.widths.clear();
	}

	private rebuild(columns = false): void {
		if (!this.original) {
			return;
		}
		this.setSelection(undefined);
		this.scrollTop = this.scroller.scrollTop = 0;
		if (columns) {
			this.scroller.scrollLeft = 0;
		}
		this.layout = [];
		this.update(this.original, this.title);
		this.focus();
	}

	private contextMenu(event: MouseEvent): void {
		if (!this.services || !isHTMLElement(event.target)) {
			return;
		}
		const cell = event.target.closest('.nyala-results-cell, .nyala-results-column');
		if (!cell) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		const column = Number(cell.getAttribute('aria-colindex')) - 2;
		const row = Number(cell.parentElement?.getAttribute('aria-rowindex')) - 2;
		const { anchor, active } = this.selection ?? {};
		if (row >= 0 && (!anchor || !active || row < Math.min(active.row, anchor.row) || row > Math.max(active.row, anchor.row) ||
			column < Math.min(active.column, anchor.column) || column > Math.max(active.column, anchor.column))) {
			this.select({ row, column }, false);
		}
		this.showActions(column, event);
	}

	private onMouse(event: MouseEvent, down: boolean): void {
		if (down ? event.button !== 0 : !this.dragging || !(event.buttons & 1)) {
			return;
		}
		if (down && isHTMLElement(event.target) && event.target.classList.contains('nyala-grid-resizer')) {
			const index = Number(event.target.parentElement?.getAttribute('aria-colindex')) - 2;
			const column = this.state?.columns[index];
			if (column) {
				event.preventDefault();
				this.resizing = { ordinal: column.ordinal, start: event.clientX, width: this.layout[index].width };
			}
			return;
		}
		const cell = isHTMLElement(event.target) ? event.target.closest('.nyala-results-cell') : null;
		if (!cell) {
			return;
		}
		event.preventDefault();
		if (down) {
			this.focus();
			this.dragging = true;
		}
		const active = {
			row: Number(cell.parentElement?.getAttribute('aria-rowindex')) - 2,
			column: Number(cell.getAttribute('aria-colindex')) - 2,
		};
		this.select(active, !down || event.shiftKey);
	}

	private onKeyDown(event: KeyboardEvent): void {
		const state = this.state;
		if (!state || event.altKey || event.isComposing) {
			return;
		}
		if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
			event.preventDefault();
			event.stopPropagation();
			this.showActions();
			return;
		}
		if (!state.rows.length) {
			return;
		}
		const lastRow = state.rowOffset + state.rows.length - 1;
		const lastColumn = state.columns.length - 1;
		if (event.ctrlKey || event.metaKey) {
			if (event.key.toLowerCase() === 'c') {
				this.copy(event.shiftKey);
			} else if (!event.shiftKey && event.key.toLowerCase() === 'a') {
				this.setSelection({ anchor: { row: state.rowOffset, column: 0 }, active: { row: lastRow, column: lastColumn } });
				status(localize('nyala.results.selectAll', "Selected {0} cached rows and {1} columns.", state.rows.length, state.columns.length));
			} else {
				return;
			}
		} else if (event.key === 'Enter' && this.selection) {
			this.inspect();
		} else if (event.key === 'Escape' && this.selection) {
			this.setSelection(undefined);
		} else {
			const active = this.selection?.active;
			const dy = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
			const dx = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
			if (!dx && !dy) {
				return;
			}
			const target = {
				row: clamp(active ? active.row + dy : state.rowOffset + Math.floor(this.scroller.scrollTop / ROW_HEIGHT), state.rowOffset, lastRow),
				column: clamp(active ? active.column + dx : this.layout.findIndex(column => column.left + column.width > this.scroller.scrollLeft), 0, lastColumn),
			};
			this.select(target, event.shiftKey);
			// The sticky header and row numbers occupy part of the visible viewport.
			const top = (target.row - state.rowOffset) * ROW_HEIGHT;
			const column = this.layout[target.column];
			const scroller = this.scroller;
			scroller.scrollTop = Math.min(top, Math.max(scroller.scrollTop, top + 2 * ROW_HEIGHT - scroller.clientHeight));
			if (column && (this.pinned === undefined || target.column !== 0)) {
				const frozen = this.pinned === undefined ? 0 : this.layout[0].width;
				scroller.scrollLeft = Math.min(column.left - frozen, Math.max(scroller.scrollLeft, column.left + GUTTER + column.width - scroller.clientWidth));
			}
		}
		event.preventDefault();
		event.stopPropagation();
	}

	private select(active: INyalaGridPosition, extend: boolean): void {
		const anchor = extend && this.selection ? this.selection.anchor : active;
		if (anchor === this.selection?.anchor && active.row === this.selection.active.row && active.column === this.selection.active.column) {
			return;
		}
		this.setSelection({ anchor, active });
	}

	private setSelection(selection: INyalaGridSelection | undefined, expired = false): void {
		const changed = !!selection !== this.hasSelection;
		this.selection = selection;
		if (!selection) {
			this.dragging = false;
		}
		for (const [index, row] of this.rendered) {
			this.paintSelection(index, row);
		}
		this.updateActiveDescendant();
		if (changed) {
			this.selectionChange.fire(expired ? 'expired' : selection ? 'selected' : 'cleared');
		}
	}

	private paintSelection(index: number, row: HTMLElement): void {
		const { anchor, active } = this.selection ?? {};
		const selectedRow = anchor && active && index >= Math.min(anchor.row, active.row) && index <= Math.max(anchor.row, active.row);
		for (let i = 1; i < row.children.length; i++) {
			const column = this.visibleColumns[i - 1];
			const cell = row.children[i];
			if (selectedRow && column >= Math.min(anchor.column, active.column) && column <= Math.max(anchor.column, active.column)) {
				cell.setAttribute('aria-selected', 'true');
			} else {
				cell.removeAttribute('aria-selected');
			}
			if (active?.row === index && active.column === column) {
				cell.id = this.cellId(active);
			} else {
				cell.removeAttribute('id');
			}
		}
	}

	private cellId(position: INyalaGridPosition): string {
		return `${this.gridId}-${position.row}-${position.column}`;
	}

	private updateActiveDescendant(): void {
		const active = this.selection?.active;
		if (active && this.rendered.has(active.row) && this.visibleColumns.includes(active.column)) {
			this.scroller.setAttribute('aria-activedescendant', this.cellId(active));
		} else {
			this.scroller.removeAttribute('aria-activedescendant');
		}
	}

	/** The toolbar can explicitly advance a short page or a locally filtered window. */
	nextPage(): void {
		if (this.original?.phase === 'ready' && this.original.hasMore) {
			this.jumpTo = this.rowNumbers ? 0 : this.original.rowOffset + this.original.rows.length;
			this.loadMore();
		}
	}

	update(original: INyalaQueryResultsState, title: string): void {
		const previous = this.state;
		const reset = !previous || previous.resultId !== original.resultId || previous.queryId !== original.queryId || previous.resultIndex !== original.resultIndex;
		const show = !original.isExplain && !!original.columns.length;
		this.title = title;
		this.original = show ? original : undefined;
		if (reset || !show) {
			this.input.clear();
			this.resizing = undefined;
			this.inspector.clear();
			this.layout = [];
			this.resetColumns();
			this.filters.clear();
			this.sort = undefined;
			this.rowNumbers = undefined;
			this.clearRows();
			this.setSelection(undefined);
			clearNode(this.header);
			this.jumpTo = undefined;
			this.scrollTop = this.scroller.scrollTop = this.scroller.scrollLeft = 0;
		}
		this.scroller.hidden = !show || !!this.inspector.value;
		if (!show) {
			this.state = undefined;
			this.windowInfo.hidden = true;
			return;
		}
		const { view: state, rowNumbers } = projectGridWindow(original, {
			sort: this.sort, filters: this.filters, pinned: this.pinned, hidden: this.hidden,
		});
		const remapped = !!rowNumbers && this.rowNumbers?.some((row, i) => row !== rowNumbers[i]);
		if (remapped || (previous && previous.rowOffset !== state.rowOffset)) {
			this.inspector.clear();
			this.scroller.hidden = false;
		}
		if (remapped) {
			this.clearRows();
		}
		this.rowNumbers = rowNumbers;
		this.state = state;
		if (this.selection && (remapped || !isSelectionRetained(state, this.selection))) {
			this.setSelection(undefined, true);
		}
		this.windowInfo.hidden = !rowNumbers || !!this.inspector.value;
		if (rowNumbers) {
			const column = original.columns.find(c => c.ordinal === this.sort?.ordinal);
			const label = localize('nyala.grid.cached', "Cached rows only · {0} of {1} shown", state.rows.length, original.rows.length);
			const details = [label];
			if (original.rows.length) {
				details.push(localize('nyala.grid.range', "Rows {0}\u2013{1}", original.rowOffset + 1, original.rowOffset + original.rows.length));
			}
			if (column) {
				details.push(this.sort?.direction === 'ascending' ? localize('nyala.grid.asc', "{0} ascending", column.name) : localize('nyala.grid.desc', "{0} descending", column.name));
			}
			if (this.filters.size) {
				details.push(localize('nyala.grid.filters', "Filters: {0}", this.filters.size));
			}
			if (original.hasMore) {
				details.push(localize('nyala.grid.explicitPage', "Use Next Page to read more (cache limit {0} rows).", NYALA_MAX_CACHED_ROWS));
			}
			this.windowLabel.textContent = details.join(' · ');
		}
		this.scroller.setAttribute('aria-label', title);
		this.scroller.setAttribute('aria-busy', String(state.phase === 'loading'));
		this.scroller.setAttribute('aria-colcount', String(state.columns.length + 1));
		this.scroller.setAttribute('aria-rowcount', String(rowNumbers ? state.rows.length + 1 :
			state.hasMore || state.rowCountEstimate === undefined || state.message ? -1 : state.rowCountEstimate + 1));
		const evicted = reset || rowNumbers ? 0 : state.rowOffset - previous.rowOffset;
		// Capture the position before reducing the table height (which can clamp scrollTop).
		const top = this.scroller.scrollTop - evicted * ROW_HEIGHT;
		this.table.style.height = (state.rows.length + 1) * ROW_HEIGHT + 'px';
		if (state.message || state.phase === 'stopped') {
			this.jumpTo = undefined;
		}
		if (this.jumpTo !== undefined && state.phase !== 'loading') {
			this.scroller.scrollTop = (this.jumpTo - state.rowOffset) * ROW_HEIGHT;
			this.jumpTo = undefined;
		} else if (evicted) {
			this.scroller.scrollTop = Math.max(0, top);
		}
		this.scrollTop = this.scroller.scrollTop;
		this.render();
	}

	private clearRows(): void {
		for (const row of this.rendered.values()) {
			row.remove();
		}
		this.rendered.clear();
	}

	private render(): void {
		const state = this.state;
		const { clientHeight: height, clientWidth: width, scrollTop } = this.scroller;
		if (!state || !width || !height) {
			return;
		}
		const down = scrollTop > this.scrollTop;
		this.scrollTop = scrollTop;
		const count = state.columns.length;
		const resized = width !== this.lastWidth || this.layout.length !== count;
		if (resized) {
			this.lastWidth = width;
			const defaultWidth = Math.max(MIN_WIDTH, (width - GUTTER) / count);
			let left = 0;
			this.layout = state.columns.map(column => {
				const preferred = this.widths.get(column.ordinal) ?? defaultWidth;
				const size = this.pinned === column.ordinal && count > 1 ? Math.min(preferred, Math.max(MIN_CUSTOM_WIDTH, width - GUTTER - MIN_CUSTOM_WIDTH)) : preferred;
				const layout = { left, width: size };
				left += size;
				return layout;
			});
			this.table.style.width = GUTTER + left + 'px';
		}

		// Keep one column of overscan on each side, plus the frozen column at index zero.
		const scrollLeft = this.scroller.scrollLeft;
		const first = Math.max(0, this.layout.findIndex(c => c.left + c.width > scrollLeft) - 1);
		const right = this.layout.findIndex(c => c.left >= scrollLeft + width - GUTTER);
		const end = right < 0 ? count : Math.min(count, right + 1);
		if (this.pinned !== undefined) {
			this.table.style.setProperty('--nyala-grid-scroll-left', scrollLeft + 'px');
		}
		if (resized || first !== this.firstColumn || end !== this.endColumn) {
			this.firstColumn = first;
			this.endColumn = end;
			this.visibleColumns = this.pinned !== undefined && first > 0 ? [0] : [];
			this.clearRows();
			clearNode(this.header);
			append(this.header, $('.nyala-results-index', { role: 'columnheader', 'aria-colindex': 1, 'aria-label': localize('nyala.results.index', 'Row number') })).textContent = '#';
			for (let index = first; index < end; index++) {
				this.visibleColumns.push(index);
			}
			for (const index of this.visibleColumns) {
				const column = state.columns[index];
				const cell = append(this.header, $('.nyala-results-column', { role: 'columnheader', 'aria-colindex': index + 2 }));
				this.placeColumn(cell, index);
				cell.textContent = column.name;
				cell.setAttribute('aria-sort', this.sort?.ordinal === column.ordinal ? this.sort.direction : 'none');
				cell.classList.toggle('nyala-grid-filtered', this.filters.has(column.ordinal));
				cell.setAttribute('aria-label', localize('nyala.results.column', 'Column {0}, {1}, {2}', column.ordinal + 1, column.name, column.nativeType));
				append(cell, $('span.nyala-grid-resizer', { 'aria-hidden': true }));
			}
		}

		const start = state.rowOffset + Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
		const stop = state.rowOffset + Math.min(state.rows.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN);
		for (const [index, row] of this.rendered) {
			if (index < start || index >= stop) {
				row.remove();
				this.rendered.delete(index);
			}
		}
		// Insert before the next visible row so DOM order follows the data even on reverse scroll.
		let next: HTMLElement | null = null;
		for (let index = stop - 1; index >= start; index--) {
			let row = this.rendered.get(index);
			if (!row) {
				row = this.createRow(index, state);
				this.rendered.set(index, row);
				this.table.insertBefore(row, next);
			}
			row.style.top = (index - state.rowOffset + 1) * ROW_HEIGHT + 'px';
			next = row;
		}

		if (this.selection) {
			this.updateActiveDescendant();
		}
		if (down && !this.rowNumbers && state.phase === 'ready' && state.hasMore && scrollTop + height * 2 >= (state.rows.length + 1) * ROW_HEIGHT) {
			this.loadMore();
		}
	}

	private placeColumn(cell: HTMLElement, index: number): void {
		const { width, left } = this.layout[index];
		cell.style.width = width + 'px';
		if (this.pinned !== undefined && index === 0) {
			cell.classList.add('nyala-grid-pinned');
		} else {
			cell.style.left = GUTTER + left + 'px';
		}
	}

	private createRow(index: number, state: INyalaQueryResultsState): HTMLElement {
		const element = $('.nyala-results-row', { role: 'row', 'aria-rowindex': index + 2 });
		append(element, $('.nyala-results-index', { role: 'rowheader', 'aria-colindex': 1 })).textContent = String((this.rowNumbers?.[index] ?? index) + 1);
		const row = state.rows[index - state.rowOffset];
		for (const column of this.visibleColumns) {
			const cell = append(element, $('.nyala-results-cell', { role: 'gridcell', 'aria-colindex': column + 2 }));
			this.placeColumn(cell, column);
			const value = row[state.columns[column].ordinal];
			const text = value ? cellText(value) : '';
			cell.textContent = text.length <= 2048 ? text : text.slice(0, 2048) + '…';
			if (value?.type === 'string' && !text) {
				cell.setAttribute('aria-label', localize('nyala.results.emptyString', 'Empty string'));
			} else if (value?.type === 'null') {
				cell.classList.add('nyala-results-null');
			} else if (text.length > 14 || text.includes('\n')) {
				cell.title = text.length > 2048 ? text.slice(0, 2048) + '…' : text;
			}
		}
		if (this.selection) {
			this.paintSelection(index, element);
		}
		return element;
	}
}
