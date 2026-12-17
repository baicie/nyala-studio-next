/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/nyalaResults.css';
import { $, addDisposableListener, AnimationFrameScheduler, append, clearNode, DisposableResizeObserver, getWindow } from '../../../../../base/browser/dom.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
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

	constructor(container: HTMLElement, private readonly loadMore: () => void) {
		super();
		this.scroller = append(container, $('.nyala-results-table-container', { tabindex: 0 }));
		this.table = append(this.scroller, $('.nyala-results-table', { role: 'table' }));
		this.header = append(this.table, $('.nyala-results-header', { role: 'row', 'aria-rowindex': 1 }));
		this.table.style.setProperty('--nyala-row-height', ROW_HEIGHT + 'px');
		this.table.style.setProperty('--nyala-gutter', GUTTER + 'px');

		const frame = this._register(new AnimationFrameScheduler(this.scroller, () => this.render()));
		this._register(addDisposableListener(this.scroller, 'scroll', () => frame.schedule()));
		const resize = this._register(new DisposableResizeObserver('NyalaResultsGrid', () => frame.schedule(), getWindow(container)));
		this._register(resize.observe(this.scroller));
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
		const show = !!state.columns.length;
		this.scroller.hidden = !show;
		this.state = show ? state : undefined;
		if (reset || !show) {
			this.clearRows();
			clearNode(this.header);
			this.endColumn = 0;
			this.jumpTo = undefined;
			this.scrollTop = this.scroller.scrollTop = this.scroller.scrollLeft = 0;
		}
		if (!show) {
			return;
		}
		this.table.setAttribute('aria-label', title);
		this.table.setAttribute('aria-busy', String(state.phase === 'loading'));
		this.table.setAttribute('aria-colcount', String(state.columns.length + 1));
		this.table.setAttribute('aria-rowcount', String(state.hasMore || state.rowCountEstimate === undefined || state.message ? -1 : state.rowCountEstimate + 1));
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
		const columnWidth = Math.max(MIN_WIDTH, (width - GUTTER) / count);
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

		if (down && state.phase === 'ready' && state.hasMore && scrollTop + height * 2 >= (state.rows.length + 1) * ROW_HEIGHT) {
			this.loadMore();
		}
	}

	private createRow(index: number, state: INyalaQueryResultsState): HTMLElement {
		const element = $('.nyala-results-row', { role: 'row', 'aria-rowindex': index + 2 });
		append(element, $('.nyala-results-index', { role: 'rowheader', 'aria-colindex': 1 })).textContent = String(index + 1);
		const row = state.rows[index - state.rowOffset];
		for (let column = this.firstColumn; column < this.endColumn; column++) {
			const cell = append(element, $('.nyala-results-cell', { role: 'cell', 'aria-colindex': column + 2 }));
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
		return element;
	}
}

function columnLeft(index: number): string {
	return `calc(var(--nyala-gutter) + ${index} * var(--nyala-column-width))`;
}

function cellText(cell: NyalaCell): string {
	switch (cell.type) {
		case 'null': return 'NULL';
		case 'bool': return cell.value ? 'true' : 'false';
		case 'int64':
		case 'decimal': return cell.text;
		case 'float64': return String(cell.value);
		case 'string': return cell.value;
		case 'timestampTz':
		case 'date': return cell.iso;
		case 'bytes': return `<bytes:${cell.encoding}:${cell.data.length}>`;
	}
}
