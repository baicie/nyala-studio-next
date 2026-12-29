/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { Event } from '../../../../../base/common/event.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ConfirmResult } from '../../../../../platform/dialogs/common/dialogs.js';
import { TestDialogService } from '../../../../../platform/dialogs/test/common/testDialogService.js';
import { TestNotificationService } from '../../../../../platform/notification/test/common/testNotificationService.js';
import { TestBeforeShutdownEvent, TestLifecycleService } from '../../../../test/browser/workbenchTestServices.js';
import { NyalaSchemaDraft } from '../../connections/browser/nyalaSchemaDraft.js';
import { NyalaSchemaInput } from '../../connections/browser/nyalaSchemaEditor.js';
import { NyalaSchemaForm } from '../../connections/browser/nyalaSchemaForm.js';
import { INyalaSchemaPreview, INyalaSchemaService, INyalaSchemaTarget, NyalaSchemaChange } from '../../connections/common/nyalaSchemaService.js';

suite('Nyala schema editor', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const target: INyalaSchemaTarget = {
		handle: { profileId: 'p_1', sessionId: 's_1', sessionGeneration: 2, runtimeGeneration: 3 },
		driver: 'postgresql', profileName: 'Library', schema: 'public', table: 'books', kind: 'table',
	};
	const review = { sql: 'DROP TABLE "public"."books"', destructive: true, implicitCommit: false };

	function editor(options: Partial<INyalaSchemaTarget>, preview: INyalaSchemaService['preview'], apply: INyalaSchemaService['apply'] = async () => assert.fail('unexpected change')) {
		const service = new class extends mock<INyalaSchemaService>() {
			override preview = preview;
			override apply = apply;
		}();
		const dialogs = new TestDialogService({ confirmed: false });
		const lifecycle = store.add(new TestLifecycleService());
		const input = store.add(new NyalaSchemaInput({ ...target, ...options }, service, dialogs, new TestNotificationService(), lifecycle));
		const root = append(mainWindow.document.body, $('.nyala-schema'));
		store.add(toDisposable(() => root.remove()));
		const form = store.add(new NyalaSchemaForm(root, input));
		const close = () => input.closeHandler.confirm([{ editor: input, groupId: 1 }]);
		const shutdown = () => {
			const event = new TestBeforeShutdownEvent();
			lifecycle.fireBeforeShutdown(event);
			return event.value;
		};
		const click = (selector: string) => root.querySelector<HTMLElement>(selector)!.click();
		const fill = (name: string, value: string) => {
			const field = root.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
			field.value = value;
			field.dispatchEvent(new mainWindow.Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
		};
		return { input, root, form, close, shutdown, click, fill, dialogs };
	}

	test('builds an independent typed change and omits unused fields', () => {
		const draft = new NyalaSchemaDraft({ ...target, operation: 'createTable', table: undefined });
		draft.table = 'items';
		Object.assign(draft.columns[0], { name: 'id', primaryKey: true, nullable: false });
		draft.columns.push({ name: 'label', type: 'text', nullable: true, primaryKey: false, defaultValue: '' });
		draft.foreignKeys.push({ name: 'id_fk', keys: 'id', referenceTable: 'books', referenceColumns: 'id' });
		const change = draft.build();
		draft.columns[0].name = 'edited';
		assert.deepStrictEqual(change, {
			operation: 'createTable', schema: 'public', table: 'items',
			columns: [{ name: 'id', type: 'integer', nullable: false, primaryKey: true }, { name: 'label', type: 'text', nullable: true, primaryKey: false, defaultValue: '' }],
			foreignKeys: [{ name: 'id_fk', columns: ['id'], referenceTable: 'books', referenceColumns: ['id'] }],
		});
		draft.operation = 'createUnique';
		draft.name = 'by_book';
		draft.keys = 'id, label';
		assert.deepStrictEqual(draft.build(), { operation: 'createUnique', schema: 'public', table: 'items', name: 'by_book', keys: ['id', 'label'] });
		draft.keys = 'id,,label';
		assert.throws(() => draft.build());
	});

	test('keeps typed column edits on the input and limits unsafe SQLite changes', async () => {
		let change: NyalaSchemaChange | undefined;
		const { root, form, input, click, fill, close } = editor({ operation: 'createTable', table: undefined, driver: 'sqlite', schema: 'main' }, async (_, value) => {
			change = value;
			return { ...review, sql: '<b>text</b>', destructive: false };
		});
		for (const operation of ['changeColumn', 'addForeignKey', 'dropForeignKey', 'replaceView']) {
			assert.ok(root.querySelector<HTMLOptionElement>(`option[value="${operation}"]`)!.disabled);
		}
		fill('table', 'items');
		fill('columnName', 'id');
		click('[name=primaryKey]');
		click('.nyala-schema-add-column');
		assert.strictEqual(root.querySelectorAll('.nyala-schema-column').length, 2);
		form.dispose();
		store.add(new NyalaSchemaForm(root, input));
		assert.strictEqual(root.querySelector<HTMLInputElement>('[name=table]')!.value, 'items');
		assert.ok(root.querySelector<HTMLInputElement>('[name=nullable]')!.disabled);
		click('.nyala-schema-column + .nyala-schema-column .nyala-schema-remove-column');
		assert.ok(input.isDirty());
		assert.strictEqual(await close(), ConfirmResult.CANCEL);
		await input.preview();
		assert.deepStrictEqual(change?.columns, [{ name: 'id', type: 'integer', primaryKey: true, nullable: false }]);
		assert.strictEqual(root.querySelector('.nyala-schema-sql')?.textContent, '<b>text</b>');
		assert.ok(!root.querySelector('.nyala-schema-sql b'));
	});

	test('opens a view with a dialect-specific operation and preserves projection order', () => {
		for (const driver of ['postgresql', 'mysql', 'sqlite'] as const) {
			const { root, input, fill } = editor({ kind: 'view', driver }, async () => assert.fail('unexpected preview'));
			const operation = driver === 'sqlite' ? 'dropView' : 'replaceView';
			assert.strictEqual(root.querySelector<HTMLSelectElement>('[name=operation]')!.value, operation);
			if (driver === 'sqlite') {
				assert.ok(!root.querySelector('[name=referenceTable]'));
				continue;
			}
			fill('referenceTable', 'volumes');
			fill('keys', 'title, id');
			assert.deepStrictEqual(input.draft.build(), {
				operation, schema: 'public', table: 'books', referenceTable: 'volumes', keys: ['title', 'id'],
			});
		}
	});

	test('keeps the changed column name bound to its definition and pairs composite foreign key columns', () => {
		const { input, fill, click } = editor({ operation: 'changeColumn', column: 'title' }, async () => assert.fail('unexpected preview'));
		fill('columnType', 'varchar');
		click('[name=hasDefault]');
		fill('defaultValue', 'O\'Neil');
		assert.deepStrictEqual(input.draft.build(), {
			operation: 'changeColumn', schema: 'public', table: 'books', name: 'title',
			columns: [{ name: 'title', type: 'varchar', nullable: true, primaryKey: false, defaultValue: 'O\'Neil' }],
		});
		fill('operation', 'addForeignKey');
		fill('name', 'book_shelf');
		fill('keys', 'library, shelf');
		fill('referenceTable', 'shelves');
		fill('referenceColumns', 'library');
		assert.throws(() => input.draft.build());
		fill('referenceColumns', 'library, id');
		assert.deepStrictEqual(input.draft.build(), {
			operation: 'addForeignKey', schema: 'public', table: 'books', name: 'book_shelf',
			keys: ['library', 'shelf'], referenceTable: 'shelves', referenceColumns: ['library', 'id'],
		});
	});

	test('destructive changes require a fresh exact name and checkbox, and uncertain replies lock replay', async () => {
		const dispatched = new DeferredPromise<'unknown'>();
		let count = 0;
		const { input, root, close, shutdown, click, fill } = editor({ operation: 'dropTable' }, async () => review, async (binding, change, proposal) => {
			count++;
			assert.strictEqual(binding.handle, target.handle);
			assert.deepStrictEqual(change, { operation: 'dropTable', schema: 'public', table: 'books' });
			assert.strictEqual(proposal.sql, review.sql);
			return dispatched.p;
		});
		await input.preview();
		click('[name=acknowledge]');
		fill('confirmName', 'Books');
		click('.nyala-schema-apply');
		assert.strictEqual(count, 0);
		fill('confirmName', 'books');
		click('.nyala-schema-apply');
		assert.strictEqual(await close(), ConfirmResult.CANCEL);
		assert.strictEqual(await shutdown(), true);
		const finished = Event.toPromise(input.onDidChange);
		await dispatched.complete('unknown');
		await finished;
		assert.strictEqual(count, 1);
		assert.ok(root.querySelector('[data-state=unknown]'));
		assert.ok(!root.querySelector('.nyala-schema-apply'));
		assert.ok(!root.querySelector('.nyala-schema-back'));
	});

	test('refuses stale approvals and does not replay an applied change after a failed catalog refresh', async () => {
		let count = 0;
		const { input, root, click } = editor({ operation: 'dropTable' }, async () => review, async () => {
			count++;
			return 'refreshFailed';
		});
		await input.preview();
		const stale = input.review!;
		click('.nyala-schema-back');
		await input.preview();
		await input.apply(stale, true, 'books');
		assert.strictEqual(count, 0);
		const current = input.review!;
		await input.apply(current, true, 'books');
		assert.strictEqual(input.isDirty(), false);
		assert.ok(root.querySelector('[data-state=refreshFailed]'));
		assert.ok(!root.querySelector('.nyala-schema-apply'));
		await input.apply(current, true, 'books');
		assert.strictEqual(count, 1);
		click('.nyala-schema-new');
		assert.strictEqual(input.draft.operation, 'createTable');
		assert.strictEqual(input.draft.table, '');
		assert.strictEqual(input.review, undefined);
	});

	test('cancels a late preview and requires another review after a declined prompt', async () => {
		const late = new DeferredPromise<INyalaSchemaPreview>();
		let count = 0;
		const { input, root, click, fill } = editor({ operation: 'dropTable' }, async () => ++count === 1 ? late.p : review, async () => 'cancelled');
		const preview = input.preview();
		click('.nyala-schema-cancel');
		await late.complete(review);
		await preview;
		assert.ok(!root.querySelector('.nyala-schema-apply'));
		await input.preview();
		fill('confirmName', 'books');
		click('[name=acknowledge]');
		click('.nyala-schema-apply');
		await Event.toPromise(input.onDidChange);
		assert.ok(!root.querySelector('.nyala-schema-apply'));
		await input.preview();
		assert.ok(!root.querySelector<HTMLInputElement>('[name=acknowledge]')!.checked);
	});
});
