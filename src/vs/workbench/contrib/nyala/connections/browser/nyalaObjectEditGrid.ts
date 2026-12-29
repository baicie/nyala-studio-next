/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType, isHTMLElement } from '../../../../../base/browser/dom.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { InputBox } from '../../../../../base/browser/ui/inputbox/inputBox.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { defaultInputBoxStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import { INyalaRowChange, NyalaGridDraft } from '../common/nyalaGridDraft.js';
import { objectButton } from './nyalaObjectData.js';
import { NyalaObjectEdits } from './nyalaObjectEdits.js';

const visibleRows = 20;

function display(value: string | null | undefined, text: boolean): string {
	return value === undefined ? 'DEFAULT' : value === null ? 'NULL' : text ? JSON.stringify(value) : value;
}

function unavailableMessage(edits: NyalaObjectEdits): string {
	return edits.sourceCatalog
		? localize('nyala.import.unavailable', "The original session or catalog has changed. Discard the draft and import the file again.")
		: localize('nyala.edit.lost', "The original session is unavailable. This draft cannot be submitted to a different session.");
}

/** Editing has one input and a small window of draft rows. The underlying preview grid is released. */
export class NyalaObjectEditGrid extends Disposable {
	private readonly bar: HTMLElement;
	private readonly status: HTMLElement;
	private readonly count: HTMLElement;
	private readonly add: Button;
	private readonly remove: Button;
	private readonly undo: Button;
	private readonly preview: Button;
	private readonly nullValue: Button;
	private readonly empty: Button;
	private readonly previous: Button;
	private readonly next: Button;
	private readonly value: InputBox;
	private readonly label: HTMLElement;
	private readonly body: HTMLElement;
	private first = 0;
	private row = 0;
	private column = 0;
	private active: HTMLElement | undefined;
	private updating = false;

	constructor(parent: HTMLElement, private readonly edits: NyalaObjectEdits, private readonly draft: NyalaGridDraft, connected: boolean) {
		super();
		this.row = edits.cursor.row;
		this.column = edits.cursor.column;
		this.bar = append(parent, $('.nyala-object-toolbar'));
		this.count = append(this.bar, $('span.nyala-object-page'));
		this.status = append(parent, $('p.nyala-object-hint', { role: 'status' }));
		if (!connected) {
			this.status.textContent = unavailableMessage(edits);
		}
		this.add = this.button('add', localize('nyala.edit.add', "Add Row"), () => {
			this.edits.change(model => this.row = model.add());
			this.column = 0;
			this.render();
			this.value.select();
		});
		this.remove = this.button('delete', localize('nyala.edit.delete', "Delete Row"), () => this.changeRow(false));
		this.undo = this.button('undo', localize('nyala.edit.undo', "Undo Row"), () => this.changeRow(true));
		this.preview = this.button('preview', localize('nyala.edit.preview', "Preview Changes"), () => this.edits.review());
		this.button('discard', localize('nyala.edit.discard', "Discard Draft"), () => this.edits.confirmDiscard());
		const field = append(parent, $('.nyala-object-toolbar.nyala-edit-field'));
		this.label = append(field, $('span.nyala-object-page'));
		this.value = this._register(new InputBox(append(field, $('.nyala-edit-input')), undefined, {
			inputBoxStyles: defaultInputBoxStyles, flexibleHeight: true, flexibleMaxHeight: 96,
		}));
		this.value.inputElement.classList.add('nyala-edit-value');
		// One extra character makes overlong pastes invalid instead of committing a truncated value.
		this.value.inputElement.maxLength = 4097;
		this.value.inputElement.autocomplete = 'off';
		this._register(this.value.onDidChange(value => {
			if (!this.updating) {
				this.set(value);
			}
		}));
		this._register(addDisposableListener(this.value.inputElement, EventType.KEY_DOWN, event => {
			if (event.key === 'Escape') {
				this.active?.focus();
				event.stopPropagation();
			}
		}));
		this.nullValue = this.button('null', localize('nyala.edit.null', "Set NULL"), () => this.set(null), field);
		this.empty = this.button('empty', localize('nyala.edit.emptyText', "Empty Text"), () => this.set(''), field);
		this.previous = this.button('previous', localize('nyala.preview.previous', "Previous"), () => this.move(this.first - visibleRows, this.column), field);
		this.next = this.button('next', localize('nyala.preview.next', "Next"), () => this.move(this.first + visibleRows, this.column), field);
		const grid = append(append(parent, $('.nyala-object-structure')), $('table.nyala-edit-grid', { 'aria-label': draft.location.name }));
		const head = append(append(grid, $('thead')), $('tr'));
		append(head, $('th', { scope: 'col' })).textContent = localize('nyala.edit.row', "Row");
		for (const column of draft.columns) {
			append(head, $('th', { scope: 'col' })).textContent = column.primaryKey
				? localize('nyala.edit.primary', "{0} (PK)", column.name) : column.name;
		}
		this.body = append(grid, $('tbody'));
		this._register(addDisposableListener(this.body, EventType.CLICK, event => {
			const cell = isHTMLElement(event.target) && event.target.closest('td');
			if (cell) {
				this.move(this.first + cell.closest('tr')!.sectionRowIndex, Math.max(0, cell.cellIndex - 1));
			}
		}));
		this._register(addDisposableListener(this.body, EventType.KEY_DOWN, event => {
			switch (event.key) {
				case 'ArrowLeft': this.move(this.row, this.column - 1); break;
				case 'ArrowRight': this.move(this.row, this.column + 1); break;
				case 'ArrowUp': this.move(this.row - 1, this.column); break;
				case 'ArrowDown': this.move(this.row + 1, this.column); break;
				case 'Enter':
				case 'F2': this.value.select(); break;
				default: return;
			}
			event.preventDefault();
			event.stopPropagation();
		}));
		this.render();
		if (connected) {
			this.status.textContent = edits.sourceCatalog
				? localize('nyala.import.hint', "Local draft in file order. Review the values and preview the batch before committing.")
				: localize('nyala.edit.hint', "Local draft in primary key order. Select a cell and edit its value above, or press Enter. Preview the batch before committing.");
		}
		if (draft.rows.length) {
			this.active?.focus();
		} else {
			this.add.focus();
		}
	}

	private button(id: string, label: string, run: () => void, bar = this.bar): Button {
		const button = objectButton(this._store, bar, label, () => {
			try {
				run();
			} catch (error) {
				this.status.textContent = error instanceof Error ? error.message : localize('nyala.edit.disabled', "This page is read-only.");
			}
		});
		button.element.classList.add('nyala-edit-' + id);
		return button;
	}

	private changeRow(undo: boolean): void {
		this.edits.change(model => undo ? model.undo(this.row) : model.remove(this.row));
		this.row = Math.max(0, Math.min(this.row, this.draft.rows.length - 1));
		this.render();
	}

	private set(value: string | null): void {
		this.edits.change(model => model.set(this.row, this.column, value));
		this.paintRow(this.row);
		this.syncControls();
	}

	private move(row: number, column: number): void {
		if (!this.draft.rows[row] || !this.draft.columns[column]) {
			return;
		}
		this.row = row;
		this.column = column;
		if (row < this.first || row >= this.first + visibleRows) {
			this.render();
		} else {
			this.syncControls();
		}
		this.active?.focus();
	}

	private render(): void {
		clearNode(this.body);
		this.first = Math.floor(this.row / visibleRows) * visibleRows;
		for (let i = this.first; i < Math.min(this.draft.rows.length, this.first + visibleRows); i++) {
			const line = append(this.body, $('tr'));
			append(line, $('td'));
			for (const field of this.draft.columns) {
				append(line, $('td', { 'data-column': field.name, tabindex: -1 }));
			}
			this.paintRow(i);
		}
		this.syncControls();
	}

	private paintRow(index: number): void {
		const row = this.draft.rows[index];
		const line = this.body.children[index - this.first];
		const number = this.draft.offset + index + 1;
		line.children[0].textContent = !row.original ? localize('nyala.edit.added', "{0} · New", number)
			: row.deleted ? localize('nyala.edit.deleted', "{0} · Delete", number)
				: this.draft.isChanged(index) ? localize('nyala.edit.modified', "{0} · Modified", number) : String(number);
		line.classList.toggle('nyala-edit-removed', row.deleted);
		row.values.forEach((value, i) => {
			const cell = line.children[i + 1];
			cell.textContent = display(value, this.draft.columns[i].type === 'text');
			cell.classList.toggle('nyala-edit-changed', !row.deleted && value !== row.original?.[i]);
		});
	}

	private syncControls(): void {
		this.edits.cursor = { row: this.row, column: this.column };
		const row = this.draft.rows[this.row];
		const field = this.draft.columns[this.column];
		const changed = !!row && this.draft.isChanged(this.row);
		const mutable = !!row && !row.deleted && !(row.original && field.primaryKey) && (changed || this.draft.canAdd);
		this.count.textContent = localize('nyala.edit.count', "Changed rows: {0} / 100", this.draft.count);
		this.add.enabled = this.draft.canAdd;
		this.remove.enabled = !!row && !row.deleted && (changed || this.draft.canAdd);
		this.undo.enabled = changed;
		this.preview.enabled = this.edits.dirty;
		this.nullValue.enabled = mutable && field.nullable && !field.primaryKey;
		this.empty.enabled = mutable && field.type === 'text';
		this.previous.enabled = this.first > 0;
		this.next.enabled = this.first + visibleRows < this.draft.rows.length;
		this.previous.element.hidden = this.next.element.hidden = this.draft.rows.length <= visibleRows;
		const label = row ? localize('nyala.edit.field', "Row {0} · {1} ({2})", this.draft.offset + this.row + 1, field.name, field.nativeType)
			: localize('nyala.preview.none', "No rows");
		this.label.textContent = label;
		this.updating = true;
		this.value.setAriaLabel(label);
		this.value.setEnabled(mutable);
		this.value.value = row?.values[this.column] ?? '';
		this.updating = false;
		if (this.active) {
			this.active.tabIndex = -1;
			this.active.removeAttribute('aria-current');
			this.active.parentElement?.classList.remove('nyala-object-selected');
		}
		this.active = this.body.children[this.row - this.first]?.children[this.column + 1] as HTMLElement | undefined;
		if (this.active) {
			this.active.tabIndex = 0;
			this.active.setAttribute('aria-current', 'true');
			this.active.parentElement?.classList.add('nyala-object-selected');
		}
	}
}

export class NyalaObjectReview extends Disposable {
	constructor(parent: HTMLElement, edits: NyalaObjectEdits, draft: NyalaGridDraft, changes: readonly INyalaRowChange[], connected: boolean) {
		super();
		const bar = append(parent, $('.nyala-object-toolbar'));
		const back = objectButton(this._store, bar, localize('nyala.edit.back', "Back to Draft"), () => edits.back());
		back.element.classList.add('nyala-edit-back');
		back.enabled = !edits.busy && !edits.unknown;
		const discard = objectButton(this._store, bar, localize('nyala.edit.discard', "Discard Draft"), () => edits.confirmDiscard());
		discard.element.classList.add('nyala-edit-discard');
		discard.enabled = !edits.busy;
		const apply = objectButton(this._store, bar, localize('nyala.edit.apply', "Commit Changes ({0})…", changes.length), () => edits.apply());
		apply.element.classList.add('nyala-edit-apply');
		apply.enabled = connected && !edits.busy && !edits.unknown;
		const status = append(parent, $('p.nyala-object-hint', { role: 'status' }));
		status.textContent = edits.busy ? localize('nyala.edit.busy', "Waiting for write authorization or transaction completion…")
			: edits.unknown ? localize('nyala.edit.unknown', "The commit outcome is unknown. Check the database before making further changes. This batch cannot be retried.")
				: edits.problem ?? (!connected ? unavailableMessage(edits)
					: localize('nyala.edit.review', "Review the original and proposed values. All statements run in one transaction. A conflict rolls back the entire batch."));
		status.classList.toggle('nyala-edit-warning', !!edits.problem || edits.unknown || !connected);
		const region = append(parent, $('.nyala-object-structure.nyala-edit-changes', { tabindex: 0, role: 'region', 'aria-label': localize('nyala.edit.preview', "Preview Changes") }));
		const table = append(region, $('table'));
		const header = append(append(table, $('thead')), $('tr'));
		for (const label of [localize('nyala.edit.row', "Row"), localize('nyala.edit.before', "Before"), localize('nyala.edit.after', "After"), 'SQL']) {
			append(header, $('th', { scope: 'col' })).textContent = label;
		}
		const body = append(table, $('tbody'));
		for (const change of changes) {
			const line = append(body, $('tr'));
			append(line, $('td')).textContent = String(change.number);
			for (const values of [change.before, change.after]) {
				append(line, $('td')).textContent = values ? draft.columns.map((field, i) => `${field.name} = ${display(values[i], field.type === 'text')}`).join('\n') : '—';
			}
			append(line, $('td.nyala-object-ddl')).textContent = change.statement.sql;
		}
		region.focus();
	}
}
