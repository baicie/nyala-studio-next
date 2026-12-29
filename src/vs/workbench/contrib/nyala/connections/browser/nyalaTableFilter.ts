/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType } from '../../../../../base/browser/dom.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { InputBox } from '../../../../../base/browser/ui/inputbox/inputBox.js';
import { Disposable, DisposableStore } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { INyalaMetadataDescribeResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { defaultButtonStyles, defaultInputBoxStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import { NyalaSqlDialect } from '../../query/common/nyalaSqlStatements.js';
import { INyalaObjectLocation } from '../common/nyalaCatalog.js';
import { filteredStatement, filterOperators, INyalaTableFilter, NyalaFilterOperator } from '../common/nyalaTableFilter.js';
import './media/nyalaTableFilter.css';

const labels: Record<NyalaFilterOperator, string> = {
	eq: localize('nyala.filter.eq', "Equals"),
	ne: localize('nyala.filter.ne', "Does Not Equal"),
	lt: localize('nyala.filter.lt', "Less Than"),
	le: localize('nyala.filter.le', "Less Than or Equal"),
	gt: localize('nyala.filter.gt', "Greater Than"),
	ge: localize('nyala.filter.ge', "Greater Than or Equal"),
	contains: localize('nyala.filter.contains', "Contains"),
	isNull: localize('nyala.filter.null', "Is NULL"),
	notNull: localize('nyala.filter.notNull', "Is Not NULL"),
};

function button(store: DisposableStore, parent: HTMLElement, id: string, label: string, run: () => void, primary = false): Button {
	const action = store.add(new Button(parent, { ...defaultButtonStyles, small: true, secondary: !primary }));
	action.element.classList.add('nyala-filter-' + id);
	action.label = label;
	store.add(action.onDidClick(run));
	return action;
}

function select(parent: HTMLElement, name: string, label: string): HTMLSelectElement {
	return append(parent, $<HTMLSelectElement>('select', { name, 'aria-label': label }));
}

type Condition = INyalaTableFilter['conditions'][number];
type Sort = INyalaTableFilter['order'][number];

/** Only validated snapshots leave this panel. Editing or cancelling never mutates the current page. */
export class NyalaTableFilter extends Disposable {
	private readonly controls = this._register(new DisposableStore());
	private readonly conditions: Condition[];
	private readonly order: Sort[];
	private readonly match: HTMLSelectElement;
	private readonly filters: HTMLElement;
	private readonly sorts: HTMLElement;
	private readonly addCondition: Button;
	private readonly addSort: Button;
	private readonly status: HTMLElement;
	private readonly submit: Button;

	constructor(
		private readonly parent: HTMLElement,
		private readonly location: INyalaObjectLocation,
		private readonly metadata: INyalaMetadataDescribeResult,
		private readonly driver: NyalaSqlDialect,
		private readonly current: INyalaTableFilter | undefined,
		apply: (value: INyalaTableFilter) => void,
		cancel: () => void,
	) {
		super();
		this.conditions = current?.conditions.slice() ?? [];
		this.order = current?.order.slice() ?? [];
		parent.classList.add('nyala-filter');
		const area = append(parent, $('.nyala-filter-body'));
		const header = append(area, $('.nyala-object-toolbar'));
		append(header, $('h3', {}, localize('nyala.filter.conditions', "Filter Rows")));
		this.match = select(header, 'match', localize('nyala.filter.match', "Match conditions"));
		append(this.match, $('option', { value: 'all' }, localize('nyala.filter.all', "Match All Conditions")));
		append(this.match, $('option', { value: 'any' }, localize('nyala.filter.any', "Match Any Condition")));
		this.match.value = current?.match ?? 'all';
		this._register(addDisposableListener(this.match, EventType.CHANGE, () => this.validate()));
		this.filters = append(area, $('.nyala-filter-rows'));
		this.addCondition = button(this._store, append(area, $('.nyala-object-toolbar')), 'add-condition', localize('nyala.filter.add', "Add Condition"), () => {
			this.conditions.push({ column: 0, operator: this.operators(0)[0], value: '' });
			this.render({ sorting: false, index: this.conditions.length - 1 });
		});
		append(area, $('p.nyala-object-hint', {}, localize('nyala.filter.empty', "To match empty text, leave the value blank. To match missing values, choose Is NULL.")));
		append(area, $('h3', {}, localize('nyala.filter.sort', "Sort by Priority")));
		this.sorts = append(area, $('.nyala-filter-rows'));
		this.addSort = button(this._store, append(area, $('.nyala-object-toolbar')), 'add-sort', localize('nyala.filter.addSort', "Add Sort Column"), () => {
			const column = this.metadata.columns.findIndex((_, index) => !this.order.some(key => key.column === index));
			if (column >= 0) {
				this.order.push({ column, direction: 'asc' });
				this.render({ sorting: true, index: this.order.length - 1 });
			}
		});

		this.status = append(parent, $('p.nyala-object-hint.nyala-filter-status', { role: 'status' }));
		const actions = append(parent, $('.nyala-object-toolbar.nyala-filter-actions'));
		button(this._store, actions, 'cancel', localize('nyala.filter.cancel', "Cancel"), cancel);
		this.submit = button(this._store, actions, 'apply', localize('nyala.filter.apply', "Apply"), () => {
			const value = this.validate();
			if (value) {
				apply(value);
			}
		}, true);
		this._register(addDisposableListener(parent, EventType.KEY_DOWN, event => {
			if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) {
				event.preventDefault();
				event.stopPropagation();
				cancel();
			}
		}));
		this.render();
		this.match.focus();
	}

	private operators(column: number): readonly NyalaFilterOperator[] {
		return filterOperators(this.metadata.columns[column].nativeType, this.driver);
	}

	private render(focus?: { sorting: boolean; index: number }): void {
		this.controls.clear();
		clearNode(this.filters);
		clearNode(this.sorts);
		const conditions = this.conditions.map((condition, index) => this.renderCondition(condition, index));
		const order = this.order.map((sort, index) => this.renderSort(sort, index));
		this.addCondition.enabled = !!this.metadata.columns.length && this.conditions.length < 8;
		this.addSort.enabled = this.order.length < Math.min(3, this.metadata.columns.length);
		this.validate();
		if (focus) {
			const next = (focus.sorting ? order : conditions)[focus.index];
			(next ?? (focus.sorting ? this.addSort : this.addCondition)).focus();
		}
	}

	private column(row: HTMLElement, selected: number, label: string): HTMLSelectElement {
		const column = select(row, 'column', label);
		for (const item of this.metadata.columns) {
			append(column, $('option', { value: String(item.ordinal) }, localize('nyala.filter.columnType', "{0} · {1}", item.name, item.nativeType)));
		}
		column.selectedIndex = selected;
		return column;
	}

	private renderCondition(condition: Condition, index: number): HTMLSelectElement {
		const row = append(this.filters, $('.nyala-object-toolbar.nyala-filter-condition'));
		const column = this.column(row, condition.column, localize('nyala.filter.column', "Column for condition {0}", index + 1));
		const operator = select(row, 'operator', localize('nyala.filter.operator', "Operator for condition {0}", index + 1));
		const host = append(row, $('.nyala-filter-value'));
		const input = this.controls.add(new InputBox(host, undefined, {
			ariaLabel: localize('nyala.filter.value', "Value for condition {0}", index + 1),
			inputBoxStyles: defaultInputBoxStyles,
		}));
		input.inputElement.name = 'value';
		input.inputElement.autocomplete = 'off';
		input.inputElement.spellcheck = false;
		input.value = condition.value;
		const reset = () => {
			clearNode(operator);
			for (const key of this.operators(column.selectedIndex)) {
				append(operator, $('option', { value: key }, labels[key]));
			}
			input.setPlaceHolder(this.metadata.columns[column.selectedIndex].nativeType);
		};
		reset();
		operator.value = condition.operator;
		host.hidden = condition.operator === 'isNull' || condition.operator === 'notNull';
		const update = () => {
			const key = this.operators(column.selectedIndex)[operator.selectedIndex];
			host.hidden = key === 'isNull' || key === 'notNull';
			this.conditions[index] = { column: column.selectedIndex, operator: key, value: host.hidden ? '' : input.value };
			this.validate();
		};
		this.controls.add(addDisposableListener(column, EventType.CHANGE, () => {
			reset();
			input.value = '';
			update();
		}));
		this.controls.add(addDisposableListener(operator, EventType.CHANGE, () => {
			input.value = '';
			update();
		}));
		this.controls.add(input.onDidChange(update));
		this.removeButton(row, index, false);
		return column;
	}

	private renderSort(sort: Sort, index: number): HTMLSelectElement {
		const row = append(this.sorts, $('.nyala-object-toolbar.nyala-filter-sort'));
		append(row, $('span', { 'aria-hidden': 'true' }, String(index + 1)));
		const column = this.column(row, sort.column, localize('nyala.filter.sortColumn', "Column for sort priority {0}", index + 1));
		const direction = select(row, 'direction', localize('nyala.filter.direction', "Direction for sort priority {0}", index + 1));
		append(direction, $('option', { value: 'asc' }, localize('nyala.filter.asc', "Ascending")));
		append(direction, $('option', { value: 'desc' }, localize('nyala.filter.desc', "Descending")));
		direction.value = sort.direction;
		const update = () => {
			this.order[index] = { column: column.selectedIndex, direction: direction.value === 'desc' ? 'desc' : 'asc' };
			this.validate();
		};
		this.controls.add(addDisposableListener(column, EventType.CHANGE, update));
		this.controls.add(addDisposableListener(direction, EventType.CHANGE, update));
		this.removeButton(row, index, true);
		return column;
	}

	private removeButton(row: HTMLElement, index: number, sorting: boolean): void {
		const remove = button(this.controls, row, 'remove', localize('nyala.filter.remove', "Remove"), () => {
			(sorting ? this.order : this.conditions).splice(index, 1);
			this.render({ sorting, index });
		});
		remove.setAriaLabel(sorting
			? localize('nyala.filter.removeSort', "Remove sort priority {0}", index + 1)
			: localize('nyala.filter.removeCondition', "Remove condition {0}", index + 1));
	}

	private validate(): INyalaTableFilter | undefined {
		const filter: INyalaTableFilter = {
			match: this.match.value === 'any' ? 'any' : 'all',
			conditions: this.conditions.slice(), order: this.order.slice(),
		};
		this.status.classList.remove('error');
		this.submit.enabled = false;
		if (!filter.conditions.length && !filter.order.length) {
			this.status.textContent = this.current
				? localize('nyala.filter.reset', "Apply to clear all conditions and sorting.")
				: localize('nyala.filter.start', "Add a condition or sort column to query the entire table.");
			this.submit.enabled = !!this.current;
			return this.current ? filter : undefined;
		}
		try {
			filteredStatement(this.location, this.driver, { metadata: this.metadata, filter });
			this.submit.enabled = true;
			this.status.textContent = localize('nyala.filter.ready', "Apply to read from the first matching row. Editing and importing stay off until you clear the filter and sort.");
			return filter;
		} catch (error) {
			this.status.classList.add('error');
			this.status.textContent = error instanceof Error ? error.message : localize('nyala.filter.invalid', "Check the selected columns and values.");
			return undefined;
		}
	}

	override dispose(): void {
		if (this._store.isDisposed) {
			return;
		}
		super.dispose();
		clearNode(this.parent);
		this.parent.classList.remove('nyala-filter');
	}
}
