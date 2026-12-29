/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { NyalaTableFilter } from '../../connections/browser/nyalaTableFilter.js';
import { INyalaTableFilter } from '../../connections/common/nyalaTableFilter.js';

suite('Nyala table filter panel', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const location = {
		handle: { profileId: 'p_1', sessionId: 's_1', sessionGeneration: 1, runtimeGeneration: 1 },
		name: 'titles', kind: 'table' as const,
	};
	const metadata = {
		columns: [
			{ ordinal: 0, name: 'id', nativeType: 'INTEGER', primaryKey: true, nullable: false },
			{ ordinal: 1, name: '<b>title</b>', nativeType: 'TEXT', nullable: true },
			{ ordinal: 2, name: 'note', nativeType: 'TEXT', nullable: true },
			{ ordinal: 3, name: 'value', nativeType: 'BLOB', nullable: true },
		],
	};

	function setup(current?: INyalaTableFilter) {
		const root = append(mainWindow.document.body, $('div'));
		store.add(toDisposable(() => root.remove()));
		const applied: INyalaTableFilter[] = [];
		let cancelled = 0;
		const panel = store.add(new NyalaTableFilter(root, location, metadata, 'sqlite', current, value => applied.push(value), () => cancelled++));
		const find = (key: string, index = 0) => root.querySelectorAll<HTMLElement>('.nyala-filter-' + key)[index];
		const field = (key: string, index = 0) => root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[name=' + key + ']')[index];
		const change = (key: string, value: string, index = 0) => {
			const element = field(key, index);
			element.value = value;
			element.dispatchEvent(new mainWindow.Event(key === 'value' ? 'input' : 'change', { bubbles: true }));
		};
		return { root, panel, applied, cancelled: () => cancelled, find, field, change };
	}

	test('combines conditions, preserves literal empty text and applies only on request', () => {
		const { find, field, change, applied, root } = setup();
		find('add-condition').click();
		change('column', '1');
		change('operator', 'contains');
		change('value', ' 空 %_ ');
		find('add-condition').click();
		change('column', '2', 1);
		change('match', 'any');
		assert.deepStrictEqual([root.querySelector('b'), applied.length, field('value', 1).value], [null, 0, '']);
		find('apply').click();
		assert.deepStrictEqual(applied, [{
			match: 'any', conditions: [
				{ column: 1, operator: 'contains', value: ' 空 %_ ' },
				{ column: 2, operator: 'eq', value: '' },
			], order: [],
		}]);
	});

	test('rejects malformed integers without exposing their content, then recovers', () => {
		const { find, change, applied } = setup();
		find('add-condition').click();
		change('value', 'private value');
		find('apply').click();
		const warning = find('status');
		assert.ok(!applied.length && warning.classList.contains('error') && warning.textContent && !warning.textContent.includes('private'));
		change('value', '12');
		find('apply').click();
		assert.deepStrictEqual(applied[0].conditions, [{ column: 0, operator: 'eq', value: '12' }]);
	});

	test('resets stale values on column changes and clears hidden values for NULL comparisons', () => {
		const { find, field, change, applied } = setup();
		find('add-condition').click();
		change('value', '42');
		change('column', '1');
		assert.strictEqual(field('value').value, '');
		change('value', 'private');
		change('operator', 'isNull');
		assert.ok(field('value').closest('[hidden]'));
		change('operator', 'eq');
		assert.strictEqual(field('value').value, '');
		change('operator', 'notNull');
		find('apply').click();
		assert.deepStrictEqual(applied[0].conditions, [{ column: 1, operator: 'notNull', value: '' }]);
	});

	test('limits the operator list for binary columns', () => {
		const { find, field, change } = setup();
		find('add-condition').click();
		change('column', '3');
		assert.deepStrictEqual(Array.from(field('operator').querySelectorAll('option'), item => item.value), ['isNull', 'notNull']);
	});

	test('adds distinct sort keys, blocks duplicates and preserves priority after removal', () => {
		const { find, change, applied } = setup();
		for (let i = 0; i < 3; i++) {
			find('add-sort').click();
		}
		assert.strictEqual(find('add-sort').getAttribute('aria-disabled'), 'true');
		change('column', '2', 1);
		find('apply').click();
		assert.strictEqual(applied.length, 0);
		find('sort', 1).querySelector<HTMLElement>('.nyala-filter-remove')!.click();
		change('direction', 'desc');
		find('apply').click();
		assert.deepStrictEqual(applied[0].order, [{ column: 0, direction: 'desc' }, { column: 2, direction: 'asc' }]);
	});

	test('caps conditions at eight and keeps every field labelled', () => {
		const { find, root } = setup();
		for (let i = 0; i < 9; i++) {
			find('add-condition').click();
		}
		assert.strictEqual(root.querySelectorAll('.nyala-filter-condition').length, 8);
		assert.ok(Array.from(root.querySelectorAll('select, input')).every(item => item.getAttribute('aria-label')));
		find('remove', 7).click();
		assert.notStrictEqual(find('add-condition').getAttribute('aria-disabled'), 'true');
	});

	test('requires an explicit change for a new filter and can clear an existing sort', () => {
		const blank = setup();
		blank.find('apply').click();
		assert.strictEqual(blank.applied.length, 0);
		blank.find('cancel').click();
		assert.strictEqual(blank.cancelled(), 1);
		const active = setup({ match: 'all', conditions: [], order: [{ column: 1, direction: 'asc' }] });
		active.find('remove').click();
		assert.strictEqual(mainWindow.document.activeElement, active.find('add-sort'));
		active.find('apply').click();
		assert.deepStrictEqual(active.applied, [{ match: 'all', conditions: [], order: [] }]);
	});

	test('reopens a draft without mutating active values, cancels on Escape and releases controls', () => {
		const initial: INyalaTableFilter = {
			match: 'any', conditions: [{ column: 1, operator: 'contains', value: 'first' }], order: [{ column: 2, direction: 'desc' }],
		};
		const { field, change, root, panel, applied, cancelled, find } = setup(initial);
		assert.deepStrictEqual(['match', 'column', 'operator', 'value', 'direction'].map(name => field(name).value), ['any', '1', 'contains', 'first', 'desc']);
		change('value', 'new');
		change('direction', 'asc');
		field('value').dispatchEvent(new mainWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
		const apply = find('apply');
		panel.dispose();
		apply.click();
		assert.deepStrictEqual([cancelled(), root.childElementCount, applied.length, initial.conditions[0].value, initial.order[0].direction], [1, 0, 0, 'first', 'desc']);
	});
});
