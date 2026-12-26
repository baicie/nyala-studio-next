/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/nyalaResults.css';
import { $, addDisposableListener, AnimationFrameScheduler, append, clearNode, DisposableResizeObserver, EventType, getWindow, isHTMLElement } from '../../../../../base/browser/dom.js';
import { status } from '../../../../../base/browser/ui/aria/aria.js';
import { Emitter } from '../../../../../base/common/event.js';
import { defaultGenerator } from '../../../../../base/common/idGenerator.js';
import { clamp } from '../../../../../base/common/numbers.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { cellText, INyalaGridPosition, INyalaGridSelection, isSelectionRetained, selectionText } from '../common/nyalaResultsSelection.js';
import { INyalaQueryResultsState } from '../common/nyalaQueryResultsService.js';

const ROW_HEIGHT = 26;
const GUTTER = 74;
const MIN_WIDTH = 152;
const OVERSCAN = 5;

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

	private columnWidth = MIN_WIDTH;
	private dragging = false;
	private readonly gridId = defaultGenerator.nextId();
	private selection: INyalaGridSelection | undefined;
	private readonly selectionChange = this._register(new Emitter<'selected' | 'cleared' | 'expired'>());
	readonly onDidChangeSelection = this.selectionChange.event;

	constructor(container: HTMLElement, private readonly loadMore: () => void, private readonly writeText: (text: string) => void) {
		super();
		this.scroller = append(container, $('.nyala-results-table-container', { tabindex: 0, role: 'grid', 'aria-readonly': true, 'aria-multiselectable': true }));
		this.table = append(this.scroller, $('.nyala-results-table', { role: 'presentation' }));
		this.header = append(this.table, $('.nyala-results-header', { role: 'row', 'aria-rowindex': 1 }));
		this.table.style.setProperty('--nyala-row-height', ROW_HEIGHT + 'px');
		this.table.style.setProperty('--nyala-gutter', GUTTER + 'px');

		this._register(addDisposableListener(this.scroller, EventType.MOUSE_DOWN, event => this.onMouse(event, true)));
		this._register(addDisposableListener(this.scroller, EventType.MOUSE_MOVE, event => this.onMouse(event, false)));
		this._register(addDisposableListener(getWindow(container), EventType.MOUSE_UP, () => this.dragging = false));
		this._register(addDisposableListener(this.scroller, EventType.BLUR, () => this.dragging = false));
		this._register(addDisposableListener(this.scroller, EventType.KEY_DOWN, event => this.onKeyDown(event)));

		const frame = this._register(new AnimationFrameScheduler(this.scroller, () => this.render()));
		this._register(addDisposableListener(this.scroller, 'scroll', () => frame.schedule()));
		const resize = this._register(new DisposableResizeObserver('NyalaResultsGrid', () => frame.schedule(), getWindow(container)));
		this._register(resize.observe(this.scroller));
	}

	focus(): void {
		if (!this.scroller.hidden) {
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

	private onMouse(event: MouseEvent, down: boolean): void {
		if (down ? event.button !== 0 : !this.dragging || !(event.buttons & 1)) {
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
		if (!state?.rows.length || event.altKey || event.isComposing) {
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
				column: clamp(active ? active.column + dx : Math.floor(this.scroller.scrollLeft / this.columnWidth), 0, lastColumn),
			};
			this.select(target, event.shiftKey);
			// The sticky header and row numbers occupy part of the visible viewport.
			const top = (target.row - state.rowOffset) * ROW_HEIGHT;
			const left = target.column * this.columnWidth;
			const scroller = this.scroller;
			scroller.scrollTop = Math.min(top, Math.max(scroller.scrollTop, top + 2 * ROW_HEIGHT - scroller.clientHeight));
			scroller.scrollLeft = Math.min(left, Math.max(scroller.scrollLeft, left + GUTTER + this.columnWidth - scroller.clientWidth));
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
			const column = this.firstColumn + i - 1;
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
		if (active && this.rendered.has(active.row) && active.column >= this.firstColumn && active.column < this.endColumn) {
			this.scroller.setAttribute('aria-activedescendant', this.cellId(active));
		} else {
			this.scroller.removeAttribute('aria-activedescendant');
		}
	}

	/** The toolbar button may also advance a short page that has no scrollbar yet. */
	nextPage(): void {
		if (this.state?.phase === 'ready' && this.state.hasMore) {
			this.jumpTo = this.state.rowOffset + this.state.rows.length;
			this.loadMore();
		}
	}

	update(state: INyalaQueryResultsState, title: string): void {
		const previous = this.state;
		const reset = !previous || previous.resultId !== state.resultId || previous.queryId !== state.queryId;
		const show = !state.isExplain && !!state.columns.length;
		this.scroller.hidden = !show;
		this.state = show ? state : undefined;
		if (reset || !show) {
			this.clearRows();
			this.setSelection(undefined);
			clearNode(this.header);
			this.endColumn = 0;
			this.jumpTo = undefined;
			this.scrollTop = this.scroller.scrollTop = this.scroller.scrollLeft = 0;
		}
		if (!show) {
			return;
		}
		if (this.selection && !isSelectionRetained(state, this.selection)) {
			this.setSelection(undefined, true);
		}
		this.scroller.setAttribute('aria-label', title);
		this.scroller.setAttribute('aria-busy', String(state.phase === 'loading'));
		this.scroller.setAttribute('aria-colcount', String(state.columns.length + 1));
		this.scroller.setAttribute('aria-rowcount', String(state.hasMore || state.rowCountEstimate === undefined || state.message ? -1 : state.rowCountEstimate + 1));
		const evicted = reset ? 0 : state.rowOffset - previous.rowOffset;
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
		const { clientHeight: height, clientWidth: width, scrollTop, scrollLeft } = this.scroller;
		if (!state || !width || !height) {
			return;
		}
		const down = scrollTop > this.scrollTop;
		this.scrollTop = scrollTop;
		const count = state.columns.length;
		const columnWidth = this.columnWidth = Math.max(MIN_WIDTH, (width - GUTTER) / count);
		const first = Math.max(0, Math.floor(scrollLeft / columnWidth) - 1);
		const end = Math.min(count, Math.ceil((scrollLeft + width - GUTTER) / columnWidth) + 1);
		this.table.style.width = GUTTER + count * columnWidth + 'px';
		this.table.style.setProperty('--nyala-column-width', columnWidth + 'px');
		if (first !== this.firstColumn || end !== this.endColumn) {
			this.firstColumn = first;
			this.endColumn = end;
			this.clearRows();
			clearNode(this.header);
			append(this.header, $('.nyala-results-index', { role: 'columnheader', 'aria-colindex': 1, 'aria-label': localize('nyala.results.index', 'Row number') })).textContent = '#';
			for (let index = first; index < end; index++) {
				const column = state.columns[index];
				const cell = append(this.header, $('.nyala-results-column', { role: 'columnheader', 'aria-colindex': index + 2 }));
				cell.style.left = columnLeft(index);
				cell.textContent = column.name;
				cell.title = column.nativeType;
				cell.setAttribute('aria-label', localize('nyala.results.column', 'Column {0}, {1}, {2}', column.ordinal + 1, column.name, column.nativeType));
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
		if (down && state.phase === 'ready' && state.hasMore && scrollTop + height * 2 >= (state.rows.length + 1) * ROW_HEIGHT) {
			this.loadMore();
		}
	}

	private createRow(index: number, state: INyalaQueryResultsState): HTMLElement {
		const element = $('.nyala-results-row', { role: 'row', 'aria-rowindex': index + 2 });
		append(element, $('.nyala-results-index', { role: 'rowheader', 'aria-colindex': 1 })).textContent = String(index + 1);
		const row = state.rows[index - state.rowOffset];
		for (let column = this.firstColumn; column < this.endColumn; column++) {
			const cell = append(element, $('.nyala-results-cell', { role: 'gridcell', 'aria-colindex': column + 2 }));
			cell.style.left = columnLeft(column);
			const value = row[state.columns[column].ordinal];
			const text = value ? cellText(value) : '';
			cell.textContent = text;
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

function columnLeft(index: number): string {
	return `calc(var(--nyala-gutter) + ${index} * var(--nyala-column-width))`;
}
