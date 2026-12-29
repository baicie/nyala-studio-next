/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { $, append } from '../../../../../base/browser/dom.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { bufferToStream, VSBuffer } from '../../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IFileDialogService, IOpenDialogOptions } from '../../../../../platform/dialogs/common/dialogs.js';
import { IFileService, IReadFileStreamOptions } from '../../../../../platform/files/common/files.js';
import { createFileStat } from '../../../../test/common/workbenchTestServices.js';
import { NyalaTableImport } from '../../connections/browser/nyalaTableImport.js';
import { NyalaGridDraft } from '../../connections/common/nyalaGridDraft.js';
import { maxImportBytes } from '../../connections/common/nyalaTableImport.js';

suite('Nyala table import panel', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const location = {
		handle: { profileId: 'p_1', sessionId: 's_1', sessionGeneration: 2, runtimeGeneration: 3 },
		schema: 'main', name: 'titles', kind: 'table' as const,
	};
	const metadata = {
		columns: [
			{ ordinal: 0, name: 'id', nativeType: 'INTEGER', primaryKey: true, nullable: false },
			{ ordinal: 1, name: 'title', nativeType: 'TEXT', nullable: true },
			{ ordinal: 2, name: 'state', nativeType: 'TEXT', nullable: false, defaultValue: '\'new\'' },
		]
	};

	function setup(content = 'id,title\n1,First') {
		const root = append(mainWindow.document.body, $('div'));
		store.add(toDisposable(() => root.remove()));
		const bytes = VSBuffer.fromString(content);
		const resource = URI.file('/private/demo.csv');
		const state = {
			selections: [resource] as URI[] | undefined,
			stat: { ...createFileStat(resource), size: bytes.byteLength },
			selects: 0, reads: 0, closed: 0,
			token: undefined as CancellationToken | undefined,
			options: undefined as IReadFileStreamOptions | undefined,
			picker: undefined as IOpenDialogOptions | undefined,
			beforeRead: async () => { },
		};
		const drafts: NyalaGridDraft[] = [];
		const dialogs = new class extends mock<IFileDialogService>() {
			override async showOpenDialog(options: IOpenDialogOptions) {
				state.picker = options;
				state.selects++;
				return state.selections;
			}
		}();
		const files = new class extends mock<IFileService>() {
			override async stat() { return state.stat; }
			override async readFileStream(_file: URI, options?: IReadFileStreamOptions, token?: CancellationToken) {
				state.reads++;
				state.token = token;
				state.options = options;
				await state.beforeRead();
				return { ...state.stat, value: bufferToStream(bytes) };
			}
		}();
		const panel = store.add(new NyalaTableImport(root, location, metadata, 'sqlite', draft => drafts.push(draft), () => state.closed++, dialogs, files));
		const control = (name: string) => root.querySelector<HTMLElement>('.nyala-import-' + name)!;
		const map = (column: number, source: number) => {
			const select = root.querySelectorAll('select')[column];
			select.value = String(source);
			select.dispatchEvent(new mainWindow.Event('change', { bubbles: true }));
		};
		return { panel, state, drafts, root, control, map };
	}

	test('maps by name and by hand, renders samples as text and only returns a local draft', async () => {
		const { panel, state, drafts, root, control, map } = setup('name,id\n<b>Unsafe</b>,12\n,13\n"",14');
		await panel.open();
		assert.deepStrictEqual(state.picker?.availableFileSystems, ['file']);
		assert.strictEqual(state.picker?.canSelectMany, false);
		assert.strictEqual(state.options?.limits?.size, maxImportBytes);
		assert.strictEqual(state.options?.length, maxImportBytes + 1);
		assert.ok(root.textContent?.includes('demo.csv'));
		assert.ok(root.textContent?.includes('titles'));
		assert.deepStrictEqual(Array.from(root.querySelectorAll('select'), select => select.value), ['1', '-1', '-1']);
		map(1, 0);
		assert.ok(root.textContent?.includes('<b>Unsafe</b>'));
		assert.strictEqual(root.querySelector('b'), null);
		assert.ok(root.textContent?.includes('NULL'));
		assert.ok(root.textContent?.includes('""'));
		assert.strictEqual(drafts.length, 0);
		const stage = control('stage');
		stage.click();
		stage.click();
		assert.strictEqual(drafts.length, 1);
		assert.deepStrictEqual(drafts[0].rows.map(row => row.values), [['12', '<b>Unsafe</b>', undefined], ['13', null, undefined], ['14', '', undefined]]);
		assert.strictEqual(drafts[0].preview().length, 3);
		assert.strictEqual(state.closed, 0);
		assert.ok(root.hidden && !root.textContent);
	});

	test('invalidating a mapping invalidates the draft and fixing it re-enables review', async () => {
		const { panel, control, map, drafts } = setup();
		await panel.open();
		map(0, 1);
		map(1, 0);
		assert.strictEqual(control('stage').getAttribute('aria-disabled'), 'true');
		assert.ok(control('status').textContent?.includes('1'));
		control('stage').click();
		assert.strictEqual(drafts.length, 0);
		map(0, 0);
		map(1, 1);
		control('stage').click();
		assert.strictEqual(drafts.length, 1);
	});

	test('limits the sample and renders JSON values as text', async () => {
		const { panel, root, control, state, drafts } = setup('[{"id":1,"title":"<img>"},{"id":2,"title":null},{"id":3,"title":"third"},{"id":4,"title":"fourth"}]');
		state.selections = [URI.file('/private/demo.JSON')];
		await panel.open();
		assert.ok(root.textContent?.includes('<img>'));
		assert.strictEqual(root.querySelector('img'), null);
		assert.ok(!root.textContent?.includes('fourth'));
		control('stage').click();
		assert.strictEqual(drafts[0].count, 4);
	});

	test('rejects remote, non-file, unsupported, linked and oversized input before reading', async () => {
		for (const value of ['vscode-remote://test/demo.csv', 'file://host/demo.csv', 'file:///tmp/demo.sql', 'link', 'size', 'directory']) {
			const { state, panel, root, control } = setup();
			switch (value) {
				case 'link': state.stat.isSymbolicLink = true; break;
				case 'size': state.stat.size = maxImportBytes + 1; break;
				case 'directory': state.stat.isFile = false; break;
				default: state.selections = [URI.parse(value)];
			}
			await panel.open();
			assert.strictEqual(state.reads, 0);
			assert.ok(control('status').textContent);
			assert.strictEqual(control('stage'), null);
			control('cancel').click();
			assert.ok(root.hidden);
			assert.strictEqual(state.closed, 1);
		}
	});

	test('never accepts a prefix after the selected file changed size', async () => {
		const { panel, state, control, drafts } = setup();
		state.stat.size++;
		await panel.open();
		assert.ok(control('status').textContent?.includes('changed'));
		assert.strictEqual(control('stage'), null);
		assert.strictEqual(drafts.length, 0);
	});

	test('a second selection revokes the previous draft even when cancelled', async () => {
		const { panel, state, control, drafts, root } = setup();
		await panel.open();
		const stage = control('stage');
		state.selections = undefined;
		await panel.open();
		stage.click();
		assert.strictEqual(drafts.length, 0);
		assert.strictEqual(state.closed, 1);
		assert.ok(root.hidden);
	});

	test('provider errors are redacted and the picker can be cancelled', async () => {
		const { panel, control, state, root } = setup();
		state.beforeRead = async () => { throw new Error('private-file-content'); };
		await panel.open();
		assert.ok(!root.textContent?.includes('private-file-content'));
		assert.ok(control('status').textContent);
		state.selections = undefined;
		await panel.open();
		assert.ok(root.hidden && !root.textContent);
		assert.strictEqual(state.closed, 1);
	});

	test('cancel or dispose invalidates a pending read and suppresses duplicate picks and late results', async () => {
		for (const disposal of [true, false]) {
			const { panel, state, root, drafts } = setup();
			const started = new DeferredPromise<void>();
			const finish = new DeferredPromise<void>();
			state.beforeRead = async () => {
				await started.complete();
				await finish.p;
			};
			const opening = panel.open();
			await started.p;
			await panel.open();
			assert.strictEqual(state.selects, 1);
			if (disposal) {
				panel.dispose();
			} else {
				root.dispatchEvent(new mainWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
			}
			assert.ok(state.token?.isCancellationRequested);
			await finish.complete();
			await opening;
			assert.ok(root.hidden && !root.textContent);
			assert.strictEqual(drafts.length, 0);
			assert.strictEqual(state.closed, disposal ? 0 : 1);
		}
	});
});
