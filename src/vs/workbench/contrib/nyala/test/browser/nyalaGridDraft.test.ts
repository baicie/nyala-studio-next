/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ConfirmResult } from '../../../../../platform/dialogs/common/dialogs.js';
import { TestDialogService } from '../../../../../platform/dialogs/test/common/testDialogService.js';
import { TestNotificationService } from '../../../../../platform/notification/test/common/testNotificationService.js';
import { TestBeforeShutdownEvent, TestLifecycleService } from '../../../../test/browser/workbenchTestServices.js';
import { NyalaObjectEditGrid, NyalaObjectReview } from '../../connections/browser/nyalaObjectEditGrid.js';
import { NyalaObjectInput } from '../../connections/browser/nyalaObjectEditor.js';
import { NyalaObjectEdits } from '../../connections/browser/nyalaObjectEdits.js';
import { NyalaGridDraft } from '../../connections/common/nyalaGridDraft.js';
import { INyalaWriteService } from '../../query/common/nyalaWrites.js';

suite('Nyala table draft editor', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const handle = { profileId: 'p_1', sessionId: 's_1', sessionGeneration: 2, runtimeGeneration: 3 };

	function editor(apply: INyalaWriteService['applyGrid'] = async () => assert.fail('unexpected write')) {
		const columns = [
			{ ordinal: 0, name: 'id', nativeType: 'INTEGER', nullable: false, primaryKey: true },
			{ ordinal: 1, name: 'name', nativeType: 'TEXT', nullable: true },
		];
		const draft = NyalaGridDraft.create({ handle, name: 'items', kind: 'table' }, { columns }, {
			columns, rowOffset: 100, rows: [[{ type: 'int64', text: '1' }, { type: 'string', value: 'before' }]],
		});
		const writes = new class extends mock<INyalaWriteService>() { override applyGrid = apply; }();
		const dialogs = new TestDialogService({ confirmed: false });
		const lifecycle = store.add(new TestLifecycleService());
		const edits = new NyalaObjectEdits(writes, dialogs, new TestNotificationService(), lifecycle);
		const input = store.add(new NyalaObjectInput(draft.location, 'Test', edits));
		edits.start(draft, [0, 100]);
		const root = append(mainWindow.document.body, $('.nyala-object-content'));
		store.add(toDisposable(() => root.remove()));
		const close = () => input.closeHandler.confirm([{ editor: input, groupId: 1 }]);
		const shutdown = () => {
			const event = new TestBeforeShutdownEvent();
			lifecycle.fireBeforeShutdown(event);
			return event.value;
		};
		return { input, edits, draft, root, dialogs, close, shutdown };
	}

	test('an imported insert draft marks its tab dirty immediately and cannot be silently replaced', async () => {
		const { input, edits, draft, close, shutdown } = editor();
		await edits.confirmDiscard();
		const events: boolean[] = [];
		store.add(input.onDidChangeDirty(() => events.push(input.isDirty())));
		draft.set(draft.add(), 0, '2');
		edits.start(draft, [0]);
		assert.deepStrictEqual(events, [true]);
		assert.strictEqual(await close(), ConfirmResult.CANCEL);
		assert.strictEqual(await shutdown(), true);
		await edits.apply();
		assert.strictEqual(edits.preview?.length ?? 0, 0);
		edits.review();
		assert.ok(edits.preview?.[0].statement.sql.startsWith('INSERT'));
	});

	test('keyboard and pointer edits stay local, survive pane disposal and render preview values as text', () => {
		const { input, edits, draft, root } = editor();
		const grid = store.add(new NyalaObjectEditGrid(root, edits, draft, true));
		const click = (selector: string) => root.querySelector<HTMLElement>(selector)!.click();
		const value = root.querySelector<HTMLTextAreaElement>('.nyala-edit-value')!;
		assert.ok(value.disabled, 'existing primary key');
		const key = root.querySelector<HTMLElement>('td[data-column="id"]')!;
		key.dispatchEvent(new mainWindow.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
		assert.strictEqual(value.value, 'before');
		assert.ok(!value.disabled);
		click('.nyala-edit-null');
		assert.strictEqual(draft.rows[0].values[1], null);
		assert.ok(input.isDirty());
		click('.nyala-edit-undo');
		assert.ok(!input.isDirty());
		click('.nyala-edit-add');
		click('tr:nth-child(2) td[data-column="name"]');
		value.value = '<script>unsafe</script>';
		value.dispatchEvent(new mainWindow.Event('input', { bubbles: true }));
		click('td[data-column="id"]');
		click('.nyala-edit-delete');
		assert.strictEqual(draft.count, 2);
		click('.nyala-edit-preview');
		grid.dispose();
		root.replaceChildren();
		assert.strictEqual(edits.draft, draft);
		assert.strictEqual(edits.preview?.length, 2);
		store.add(new NyalaObjectReview(root, edits, draft, edits.preview!, false));
		assert.strictEqual(root.querySelector('script'), null);
		assert.ok(root.textContent?.includes('<script>unsafe</script>'));
		assert.ok(root.textContent?.includes('before'));
		assert.ok(root.textContent?.includes('DELETE FROM'));
		assert.ok(root.textContent?.includes('INSERT INTO'));
		assert.strictEqual(root.querySelector('.nyala-edit-apply')?.getAttribute('aria-disabled'), 'true');
	});

	test('requires an explicit preview, prevents double apply and closing while busy, and refreshes only after commit', async () => {
		const commit = new DeferredPromise<'committed'>();
		let calls = 0;
		const { input, edits, close, shutdown } = editor(async (target, statements) => {
			assert.strictEqual(target, handle);
			assert.strictEqual(statements.length, 1);
			assert.strictEqual(statements[0].bindings?.[0].value, 'new');
			calls++;
			return commit.p;
		});
		edits.change(model => model.set(0, 1, 'new'));
		await edits.apply();
		assert.strictEqual(calls, 0);
		edits.review();
		const pending = edits.apply();
		await edits.apply();
		assert.strictEqual(calls, 1);
		assert.strictEqual(await close(), ConfirmResult.CANCEL);
		assert.strictEqual(await shutdown(), true);
		await commit.complete('committed');
		await pending;
		assert.strictEqual(edits.draft, undefined);
		assert.deepStrictEqual(edits.offsets, [0, 100]);
		assert.ok(!input.isDirty());
	});

	test('keeps the snapshot on conflict or cancellation and blocks retries after an unknown commit outcome', async () => {
		let calls = 0;
		const { draft, edits } = editor(async () => {
			if (++calls === 1) {
				throw new Error('Conflict');
			}
			return calls === 2 ? 'cancelled' : 'unknown';
		});
		edits.change(model => model.remove(0));
		edits.review();
		const reviewed = edits.preview;
		await edits.apply();
		assert.strictEqual(edits.problem, 'Conflict');
		assert.strictEqual(edits.preview, reviewed);
		await edits.apply();
		assert.strictEqual(edits.draft, draft);
		assert.ok(edits.dirty);
		await edits.apply();
		assert.ok(edits.unknown);
		edits.back();
		await edits.apply();
		assert.strictEqual(calls, 3);
		assert.strictEqual(edits.preview, reviewed);
	});

	test('reviewing a new row on a later page restores the same cell and refuses stale submissions', async () => {
		const { draft, edits, root } = editor();
		edits.change(model => {
			for (let i = 0; i < 20; i++) {
				model.set(model.add(), 1, 'item ' + i);
			}
		});
		const grid = store.add(new NyalaObjectEditGrid(root, edits, draft, true));
		assert.strictEqual(root.querySelectorAll('tbody tr').length, 20);
		root.querySelector<HTMLElement>('.nyala-edit-next')!.click();
		assert.strictEqual(root.querySelectorAll('tbody tr').length, 1);
		root.querySelector<HTMLElement>('td[data-column="name"]')!.click();
		edits.review();
		grid.dispose();
		root.replaceChildren();
		draft.set(20, 1, 'changed after review');
		await edits.apply();
		assert.strictEqual(edits.problem, undefined);
		edits.back();
		store.add(new NyalaObjectEditGrid(root, edits, draft, true));
		assert.strictEqual(root.querySelector<HTMLTextAreaElement>('.nyala-edit-value')!.value, 'changed after review');
	});

	test('protects close and shutdown, including a newer edit made during discard confirmation', async () => {
		const { input, edits, dialogs, close, shutdown } = editor();
		edits.change(model => model.remove(0));
		assert.ok(input.closeHandler.showConfirm());
		assert.strictEqual(await close(), ConfirmResult.CANCEL);
		assert.strictEqual(await shutdown(), true);
		dialogs.setConfirmResult({ confirmed: true });
		assert.strictEqual(await shutdown(), false);
		assert.ok(input.isDirty(), 'another shutdown listener can still veto');
		dialogs.setConfirmResult({ confirmed: true });
		const closing = close();
		edits.change(model => model.add());
		assert.strictEqual(await closing, ConfirmResult.CANCEL);
		dialogs.setConfirmResult({ confirmed: true });
		assert.strictEqual(await close(), ConfirmResult.DONT_SAVE);
		assert.ok(!input.isDirty());
	});
});
