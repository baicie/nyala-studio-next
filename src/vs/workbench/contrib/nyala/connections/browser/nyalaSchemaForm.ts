/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType, isAncestorOfActiveElement } from '../../../../../base/browser/dom.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { Disposable, DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { localize } from '../../../../../nls.js';
import { defaultButtonStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import { NyalaSchemaChange } from '../common/nyalaSchemaService.js';
import { INyalaForeignKeyDraft, newColumn, NyalaColumnDraft } from './nyalaSchemaDraft.js';
import type { NyalaSchemaInput } from './nyalaSchemaEditor.js';

const operations: Record<NyalaSchemaChange['operation'], string> = {
	createTable: localize('nyala.schema.createTable', "Create Table"),
	renameTable: localize('nyala.schema.renameTable', "Rename Table"),
	addColumn: localize('nyala.schema.addColumn', "Add Column"),
	changeColumn: localize('nyala.schema.changeColumn', "Change Column Definition"),
	renameColumn: localize('nyala.schema.renameColumn', "Rename Column"),
	dropColumn: localize('nyala.schema.dropColumn', "Drop Column"),
	createIndex: localize('nyala.schema.createIndex', "Create Index"),
	createUnique: localize('nyala.schema.createUnique', "Create Unique Index"),
	dropIndex: localize('nyala.schema.dropIndex', "Drop Index"),
	addForeignKey: localize('nyala.schema.addForeignKey', "Add Foreign Key"),
	dropForeignKey: localize('nyala.schema.dropForeignKey', "Drop Foreign Key"),
	createView: localize('nyala.schema.createView', "Create View"),
	replaceView: localize('nyala.schema.replaceView', "Replace View"),
	dropView: localize('nyala.schema.dropView', "Drop View"),
	dropTable: localize('nyala.schema.dropTable', "Drop Table"),
};

const types: Record<NyalaColumnDraft['type'], string> = {
	integer: 'INTEGER', bigint: 'BIGINT', text: 'TEXT', varchar: 'VARCHAR(255)', real: 'REAL',
	decimal: 'DECIMAL(18,6)', boolean: 'BOOLEAN', date: 'DATE', timestamp: 'TIMESTAMP',
};

const sqliteUnavailable = new Set(['addForeignKey', 'dropForeignKey', 'changeColumn', 'replaceView']);

export class NyalaSchemaForm extends Disposable {
	private readonly controls = this._register(new DisposableStore());
	private status!: HTMLElement;
	private focusTarget?: HTMLElement;
	private operation?: HTMLSelectElement;
	private addKey?: HTMLElement;
	private readonly columnNames: HTMLInputElement[] = [];
	private readonly keyNames: HTMLInputElement[] = [];

	constructor(private readonly root: HTMLElement, private readonly input: NyalaSchemaInput) {
		super();
		this._register(input.onDidChange(() => this.render()));
		this._register(input.onWillDispose(() => this.dispose()));
		this.render();
	}

	focus(): void {
		(this.focusTarget ?? this.root).focus();
	}

	private button(parent: HTMLElement, id: string, label: string, run: () => void, primary = false): Button {
		const button = this.controls.add(new Button(parent, { ...defaultButtonStyles, secondary: !primary, small: !primary }));
		button.element.classList.add('nyala-schema-' + id);
		button.label = label;
		this.controls.add(button.onDidClick(run));
		return button;
	}

	private label(parent: HTMLElement, title: string): HTMLElement {
		const label = append(parent, $('label.nyala-schema-field'));
		append(label, $('span', {}, title));
		return label;
	}

	private text(parent: HTMLElement, name: string, title: string, value: string, change: (value: string) => void, limit = 64): HTMLInputElement {
		const field = append(this.label(parent, title), $<HTMLInputElement>('input', { type: 'text', name, autocomplete: 'off', spellcheck: 'false' }));
		field.value = value;
		field.maxLength = limit;
		this.controls.add(addDisposableListener(field, EventType.INPUT, () => {
			this.editing();
			change(field.value);
		}));
		return field;
	}

	private toggle(parent: HTMLElement, name: string, title: string, checked: boolean, change: (value: boolean) => void): HTMLInputElement {
		const label = append(parent, $('label.nyala-schema-check'));
		const field = append(label, $<HTMLInputElement>('input', { type: 'checkbox', name }));
		append(label, $('span', {}, title));
		field.checked = checked;
		this.controls.add(addDisposableListener(field, EventType.CHANGE, () => {
			this.editing();
			change(field.checked);
		}));
		return field;
	}

	private select<T extends string>(parent: HTMLElement, name: string, title: string, options: Record<T, string>, value: T,
		change: (selected: T) => void, disabled?: ReadonlySet<string>): HTMLSelectElement {
		const field = append(this.label(parent, title), $<HTMLSelectElement>('select', { name }));
		for (const item in options) {
			const option = append(field, $<HTMLOptionElement>('option', { value: item }, options[item]));
			option.disabled = !!disabled?.has(item);
		}
		field.value = value;
		this.controls.add(addDisposableListener(field, EventType.CHANGE, () => {
			const selected = field.value;
			if (Object.hasOwn(options, selected) && !disabled?.has(selected)) {
				this.editing();
				change(selected as T);
			}
		}));
		return field;
	}

	private render(): void {
		const focused = isAncestorOfActiveElement(this.root);
		this.controls.clear();
		this.focusTarget = this.operation = this.addKey = undefined;
		this.columnNames.length = this.keyNames.length = 0;
		clearNode(this.root);
		const { state, target, status, review } = this.input;
		const frame = append(this.root, $('.nyala-schema-frame', { 'data-state': state }));
		const header = append(frame, $('.nyala-schema-header'));
		append(header, $('span', { 'aria-hidden': 'true' })).classList.add(...ThemeIcon.asClassNameArray(Codicon.database));
		append(header, $('h2', {}, target.profileName));
		append(header, $('span.nyala-schema-driver', {}, target.driver === 'sqlite' ? 'SQLite' : target.driver === 'mysql' ? 'MySQL' : 'PostgreSQL'));
		const body = append(frame, $('.nyala-schema-body'));
		const footer = append(frame, $('.nyala-schema-footer'));
		this.status = append(footer, $('p.nyala-schema-status', { role: 'status', tabindex: -1 }));
		const actions = append(footer, $('.nyala-schema-actions'));
		if (state === 'previewing') {
			this.status.textContent = localize('nyala.schema.previewing', "Generating DDL…");
			this.button(actions, 'cancel', localize('nyala.schema.cancel', "Cancel"), () => this.input.cancelPreview());
		} else if (review) {
			this.review(body, actions);
		} else {
			this.design(body);
			this.status.textContent = status ?? localize('nyala.schema.local', "Local draft. Previewing SQL does not modify the database.");
			this.status.classList.toggle('warning', !!status);
			this.button(actions, 'preview', localize('nyala.schema.preview', "Preview SQL"), () => this.input.preview(), true);
		}
		if (focused) {
			if (status || state === 'previewing') {
				this.status.focus();
			} else {
				this.focus();
			}
		}
	}

	private design(body: HTMLElement): void {
		const { draft, target } = this.input;
		const sqlite = target.driver === 'sqlite';
		const fields = append(body, $('.nyala-schema-fields'));
		this.operation = this.select(fields, 'operation', localize('nyala.schema.operation', "Operation"), operations, draft.operation, operation => {
			draft.operation = operation;
			this.rerender(() => this.operation);
		}, sqlite ? sqliteUnavailable : undefined);
		const schema = this.text(fields, 'schema', target.driver === 'mysql' ? localize('nyala.schema.database', "Database") : localize('nyala.schema.schema', "Schema"), draft.schema, text => draft.schema = text);
		schema.readOnly = target.driver !== 'postgresql';
		const view = draft.operation === 'createView' || draft.operation === 'replaceView' || draft.operation === 'dropView';
		this.focusTarget = this.text(fields, 'table', view ? localize('nyala.schema.viewName', "View name") : localize('nyala.schema.tableName', "Table name"), draft.table, text => draft.table = text);
		if (sqlite) {
			this.hint(body, localize('nyala.schema.sqlite', "SQLite supports foreign keys at table creation. To protect existing data, this designer does not rebuild tables or replace SQLite views."));
		}
		this.details(body);
	}

	private editing(): void {
		if (this.input.state === 'design') {
			this.input.modified();
			if (this.status.classList.contains('warning')) {
				this.status.textContent = '';
				this.status.classList.remove('warning');
			}
		}
	}

	private rerender(target: () => HTMLElement | undefined): void {
		this.input.modified();
		this.render();
		target()?.focus();
	}

	private hint(body: HTMLElement, message: string, warning = false): void {
		const hint = append(body, $('p.nyala-schema-hint', {}, message));
		hint.classList.toggle('warning', warning);
	}

	private details(body: HTMLElement): void {
		const { draft, target } = this.input;
		if (draft.operation === 'createTable' || draft.operation === 'addColumn' || draft.operation === 'changeColumn') {
			if (draft.operation === 'changeColumn') {
				this.hint(body, target.driver === 'mysql'
					? localize('nyala.schema.modify', "MySQL MODIFY replaces the full column definition. Review all attributes. Omitted attributes, including defaults, can be lost.")
					: localize('nyala.schema.alter', "Provide the new type and nullability. Leaving the default unchecked removes the existing default."), true);
			}
			this.columnRows(body);
			return;
		}
		const fields = append(body, $('.nyala-schema-fields'));
		switch (draft.operation) {
			case 'renameColumn':
			case 'dropColumn':
				this.text(fields, 'name', localize('nyala.schema.columnName', "Column name"), draft.name, text => draft.name = text);
				if (draft.operation === 'renameColumn') {
					this.text(fields, 'newName', localize('nyala.schema.newColumn', "New column name"), draft.newName, text => draft.newName = text);
				} else {
					this.hint(body, localize('nyala.schema.columnData', "Dropping a column permanently removes its data."), true);
				}
				break;
			case 'renameTable':
				this.text(fields, 'newName', localize('nyala.schema.newTable', "New table name"), draft.newName, text => draft.newName = text);
				break;
			case 'createIndex':
			case 'createUnique':
			case 'dropIndex':
				this.text(fields, 'name', localize('nyala.schema.index', "Index name"), draft.name, text => draft.name = text);
				if (draft.operation !== 'dropIndex') {
					this.keys(fields, draft);
				} else {
					this.hint(body, localize('nyala.schema.dropIndexHint', "Dropping a unique index also removes its uniqueness protection."), true);
				}
				break;
			case 'addForeignKey':
				this.foreignKey(fields, draft);
				break;
			case 'dropForeignKey':
				this.text(fields, 'name', localize('nyala.schema.constraint', "Constraint name"), draft.name, text => draft.name = text);
				break;
			case 'createView':
			case 'replaceView':
				this.text(fields, 'referenceTable', localize('nyala.schema.source', "Source table"), draft.referenceTable, text => draft.referenceTable = text);
				this.keys(fields, draft);
				this.hint(body, localize('nyala.schema.projection', "The view selects these columns in order from one table in this schema."));
				break;
			case 'dropTable':
				this.hint(body, localize('nyala.schema.tableData', "Dropping a table permanently removes all of its rows."), true);
				break;
			case 'dropView':
				this.hint(body, localize('nyala.schema.dependencies', "Queries and other objects may depend on this view."), true);
				break;
		}
	}

	private keys(parent: HTMLElement, value: INyalaForeignKeyDraft): void {
		this.text(parent, 'keys', localize('nyala.schema.keys', "Columns (comma-separated)"), value.keys, text => value.keys = text, 2080);
	}

	private foreignKey(parent: HTMLElement, key: INyalaForeignKeyDraft): void {
		this.keyNames.push(this.text(parent, 'name', localize('nyala.schema.constraint', "Constraint name"), key.name, value => key.name = value));
		this.keys(parent, key);
		this.text(parent, 'referenceTable', localize('nyala.schema.reference', "Referenced table"), key.referenceTable, value => key.referenceTable = value);
		this.text(parent, 'referenceColumns', localize('nyala.schema.references', "Referenced columns (comma-separated)"), key.referenceColumns, value => key.referenceColumns = value, 2080);
	}

	private columnRows(body: HTMLElement): void {
		const { draft } = this.input;
		const creating = draft.operation === 'createTable';
		const columns = creating ? draft.columns : [draft.operation === 'changeColumn' ? draft.changedColumn : draft.addedColumn];
		const title = append(body, $('.nyala-schema-section'));
		append(title, $('h3', {}, localize('nyala.schema.columns', "Columns ({0})", columns.length)));
		if (creating) {
			const add = this.button(title, 'add-column', localize('nyala.schema.addColumn', "Add Column"), () => {
				columns.push(newColumn());
				this.rerender(() => this.columnNames.at(-1));
			});
			add.enabled = columns.length < 32;
		}
		for (const [index, value] of columns.entries()) {
			const row = append(body, $('.nyala-schema-column', { role: 'group', 'aria-label': localize('nyala.schema.row', "Column {0}", index + 1) }));
			this.columnNames.push(this.text(row, 'columnName', localize('nyala.schema.columnName', "Column name"), value.name, text => value.name = text));
			this.select(row, 'columnType', localize('nyala.schema.columnType', "Type"), types, value.type, type => value.type = type);
			const options = append(row, $('.nyala-schema-options'));
			const nullable = this.toggle(options, 'nullable', localize('nyala.schema.nullable', "Allow NULL"), value.nullable, checked => value.nullable = checked);
			nullable.disabled = value.primaryKey;
			if (creating) {
				this.toggle(options, 'primaryKey', localize('nyala.schema.primary', "Primary key"), value.primaryKey, checked => {
					value.primaryKey = checked;
					nullable.disabled = checked;
					if (checked) {
						value.nullable = nullable.checked = false;
					}
				});
			}
			const defaultGroup = append(row, $('.nyala-schema-default'));
			this.toggle(defaultGroup, 'hasDefault', localize('nyala.schema.useDefault', "Set default"), value.defaultValue !== undefined, checked => {
				text.disabled = !checked;
				value.defaultValue = checked ? text.value : undefined;
			});
			const text = this.text(defaultGroup, 'defaultValue', localize('nyala.schema.literal', "Literal value"), value.defaultValue ?? '', next => value.defaultValue = next, 513);
			text.disabled = value.defaultValue === undefined;
			if (creating) {
				const remove = this.button(row, 'remove-column', localize('nyala.schema.remove', "Remove"), () => {
					columns.splice(index, 1);
					this.rerender(() => this.columnNames[Math.min(index, columns.length - 1)]);
				});
				remove.enabled = columns.length > 1;
			}
		}
		this.hint(body, localize('nyala.schema.defaultHint', "Enter defaults without SQL quotes. For text, a checked default with a blank value sets an empty string."));
		if (creating) {
			const header = append(body, $('.nyala-schema-section'));
			append(header, $('h3', {}, localize('nyala.schema.foreignKeys', "Foreign keys ({0})", draft.foreignKeys.length)));
			const add = this.button(header, 'add-foreign-key', localize('nyala.schema.addForeignKey', "Add Foreign Key"), () => {
				draft.foreignKeys.push({ name: '', keys: '', referenceTable: '', referenceColumns: '' });
				this.rerender(() => this.keyNames.at(-1));
			});
			this.addKey = add.element;
			add.enabled = draft.foreignKeys.length < 8;
			for (const [index, key] of draft.foreignKeys.entries()) {
				const row = append(body, $('.nyala-schema-foreign-key', { role: 'group', 'aria-label': localize('nyala.schema.foreignKey', "Foreign key {0}", index + 1) }));
				this.foreignKey(row, key);
				this.button(row, 'remove-foreign-key', localize('nyala.schema.remove', "Remove"), () => {
					draft.foreignKeys.splice(index, 1);
					this.rerender(() => this.addKey);
				});
			}
		}
	}

	private review(body: HTMLElement, actions: HTMLElement): void {
		const { state, review } = this.input;
		if (!review) {
			return;
		}
		const { change, preview } = review;
		append(body, $('h3', {}, localize('nyala.schema.review', "{0} · {1}.{2}", operations[change.operation], change.schema, change.table)));
		this.focusTarget = append(body, $('pre.nyala-schema-sql', { tabindex: 0, 'aria-label': localize('nyala.schema.sql', "Generated DDL") }, preview.sql));
		if (state === 'applying') {
			this.status.textContent = localize('nyala.schema.applying', "Waiting for confirmation or a response from the database. Keep this tab open.");
			return;
		}
		if (state === 'unknown') {
			this.status.classList.add('warning');
			this.status.textContent = localize('nyala.schema.unknown', "The outcome is unknown. Verify the object in a separate session before making any other changes. Closing this draft will not undo database changes.");
			return;
		}
		if (state === 'applied' || state === 'refreshFailed') {
			this.status.classList.toggle('warning', state === 'refreshFailed');
			this.status.textContent = state === 'applied'
				? localize('nyala.schema.applied', "Schema change applied. Reopen any affected objects to see their new structure.")
				: localize('nyala.schema.refreshFailed', "Change applied, but the catalog could not refresh. Refresh the connection instead of retrying the change.");
			this.button(actions, 'new', localize('nyala.schema.new', "New Change"), () => this.input.reset());
			return;
		}
		this.hint(body, preview.implicitCommit
			? localize('nyala.schema.mysql', "MySQL commits DDL implicitly. You cannot roll this change back. Verify your backup before continuing.")
			: localize('nyala.schema.committed', "This change will be committed immediately after confirmation. You cannot undo a successful commit with Rollback."), true);
		if (preview.destructive) {
			this.hint(body, localize('nyala.schema.destructive', "This operation can remove data or break dependent objects. Check the target and SQL carefully."), true);
		}
		const sync = () => {
			apply.enabled = acknowledged.checked && (!preview.destructive || name?.value === change.table);
		};
		const name = preview.destructive ? this.text(body, 'confirmName', localize('nyala.schema.confirmName', "Type {0} to confirm the target", change.table), '', sync) : undefined;
		const acknowledged = this.toggle(body, 'acknowledge', localize('nyala.schema.ack', "I verified the target, SQL and effect on existing data."), false, sync);
		this.status.textContent = localize('nyala.schema.approval', "The next step requires explicit authorization for this change.");
		this.button(actions, 'back', localize('nyala.schema.back', "Back to Design"), () => this.input.back());
		const apply = this.button(actions, 'apply', localize('nyala.schema.apply', "Apply Change…"), () => this.input.apply(review, acknowledged.checked, name?.value ?? ''), true);
		apply.enabled = false;
	}

	override dispose(): void {
		clearNode(this.root);
		super.dispose();
	}
}
