/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { Emitter } from '../../../../../base/common/event.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CommandsRegistry, ICommandService } from '../../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { ConfigurationScope, Extensions, IConfigurationRegistry } from '../../../../../platform/configuration/common/configurationRegistry.js';
import { IConfirmation, IDialogService, IPrompt } from '../../../../../platform/dialogs/common/dialogs.js';
import { TestInstantiationService } from '../../../../../platform/instantiation/test/common/instantiationServiceMock.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IQuickInputButton, IQuickInputHideEvent, IQuickInputService, IQuickPick, IQuickPickDidAcceptEvent, IQuickPickItem, IQuickPickItemButtonEvent, QuickInputHideReason } from '../../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { INyalaConnectionService, INyalaConnectionState } from '../../connections/common/nyalaConnectionService.js';
import { NYALA_CLEAR_QUERY_HISTORY_COMMAND_ID, NYALA_QUERY_HISTORY_COMMAND_ID, NYALA_QUERY_HISTORY_PRIVACY_COMMAND_ID } from '../../query/browser/nyalaQueryHistory.contribution.js';
import { INyalaHistoryEntry, INyalaQueryHistoryService, NYALA_QUERY_HISTORY_MODE_SETTING, NyalaHistoryMode } from '../../query/common/nyalaQueryHistory.js';

class HistoryPicker extends mock<IQuickPick<IQuickPickItem>>() {
	private readonly store = new DisposableStore();
	private readonly willHideEmitter = this.store.add(new Emitter<IQuickInputHideEvent>());
	private readonly hidden = this.store.add(new Emitter<IQuickInputHideEvent>());
	readonly accepted = this.store.add(new Emitter<IQuickPickDidAcceptEvent>());
	readonly toolbar = this.store.add(new Emitter<IQuickInputButton>());
	readonly row = this.store.add(new Emitter<IQuickPickItemButtonEvent<IQuickPickItem>>());
	override readonly onWillHide = this.willHideEmitter.event;
	override readonly onDidHide = this.hidden.event;
	override readonly onDidAccept = this.accepted.event;
	override readonly onDidTriggerButton = this.toolbar.event;
	override readonly onDidTriggerItemButton = this.row.event;
	override buttons: readonly IQuickInputButton[] = [];
	override items: readonly IQuickPickItem[] = [];
	override activeItems: readonly IQuickPickItem[] = [];
	override selectedItems: readonly IQuickPickItem[] = [];
	override value = '';
	override show(): void { }
	override hide(): void {
		this.willHideEmitter.fire({ reason: QuickInputHideReason.Other });
		this.hidden.fire({ reason: QuickInputHideReason.Other });
	}
	override dispose(): void { this.store.dispose(); }

	button(tooltip: string, item?: IQuickPickItem): void {
		const button = (item ? item.buttons : this.buttons)?.find(b => b.tooltip === tooltip);
		assert.ok(button);
		if (item) {
			this.row.fire({ item, button });
		} else {
			this.toolbar.fire(button);
		}
	}
}

suite('Nyala query history commands', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const fingerprint = 'a'.repeat(40);
	const first: INyalaHistoryEntry = {
		id: 'h_1', profileId: 'p_1', driver: 'mysql', startedAt: new Date(2026, 0, 2, 3, 4, 5).getTime(),
		elapsedMs: 15, state: 'completed', mode: 'statement', text: 'SELECT $(gear) FROM items', fingerprint, favorite: false
	};

	function setupCommands(mode: NyalaHistoryMode = 'redacted') {
		const services = store.add(new TestInstantiationService());
		const picker = store.add(new HistoryPicker());
		const changes = store.add(new Emitter<void>());
		const profiles = store.add(new Emitter<void>());
		const connections: INyalaConnectionState[] = [{
			profile: { profileId: 'p_1', displayName: 'shop $(star)', target: { driver: 'mysql', host: 'db.example.test', port: 3306, database: 'shop', user: 'reader', sslMode: 'verify-full', readOnly: true } },
			status: 'disconnected'
		}];
		const history = {
			mode, entries: [first, { ...first, id: 'h_2', profileId: 'p_2', driver: 'postgresql', state: 'interrupted', favorite: true }] as INyalaHistoryEntry[],
			onDidChange: changes.event,
			record() { assert.fail('History actions must not execute queries.'); },
			toggleFavorite(id: string) {
				this.entries = this.entries.map(e => e.id === id ? { ...e, favorite: !e.favorite } : e);
				changes.fire();
			},
			remove(id: string) { this.entries = this.entries.filter(e => e.id !== id); changes.fire(); },
			clear() { this.entries = []; changes.fire(); },
		};
		const confirmations: IConfirmation[] = [];
		const details: IPrompt<void>[] = [];
		const settings: [string, string, ConfigurationTarget][] = [];
		const options = { choice: 'Redacted SQL', confirmed: true };
		services.stub(INyalaQueryHistoryService, history);
		services.stub(ICommandService, {}, 'executeCommand', () => assert.fail('Unexpected command'));
		services.stub(INyalaConnectionService, { connections, onDidChangeConnections: profiles.event });
		services.stub(IQuickInputService, {}, 'createQuickPick', () => picker);
		services.stub(IQuickInputService, 'pick', async (items: IQuickPickItem[]) => items.find(item => item.label === options.choice));
		services.stub(INotificationService, { error() { assert.fail('unexpected error'); }, info() { } });
		services.stub(IDialogService, {
			async confirm(request) {
				confirmations.push(request);
				return { confirmed: options.confirmed };
			},
		}, 'prompt', async (request: IPrompt<void>) => { details.push(request); return {}; });
		services.stub(IConfigurationService, {}, 'updateValue', async (key: string, value: string, target: ConfigurationTarget) => { settings.push([key, value, target]); });
		const run = async (id: string) => {
			const command = CommandsRegistry.getCommand(id);
			assert.ok(command);
			await services.invokeFunction(accessor => command.handler(accessor));
		};
		return { picker, changes, profiles, connections, history, options, confirmations, details, settings, run };
	}

	test('history defaults off, cannot be enabled by workspace settings and only writes local user settings after confirmation', async () => {
		const setting = Registry.as<IConfigurationRegistry>(Extensions.Configuration).getConfigurationProperties()[NYALA_QUERY_HISTORY_MODE_SETTING];
		assert.deepStrictEqual([setting.scope, setting.default, setting.enum, setting.ignoreSync], [ConfigurationScope.MACHINE, 'off', ['off', 'metadata', 'redacted'], true]);
		const { options, confirmations, settings, run } = setupCommands('off');
		options.confirmed = false;
		await run(NYALA_QUERY_HISTORY_PRIVACY_COMMAND_ID);
		assert.deepStrictEqual(settings, []);
		assert.match(String(confirmations[0].detail), /sensitive/i);
		options.confirmed = true;
		await run(NYALA_QUERY_HISTORY_PRIVACY_COMMAND_ID);
		assert.deepStrictEqual(settings, [['nyala.query.historyMode', 'redacted', ConfigurationTarget.USER_LOCAL]]);
	});

	test('off and metadata-only changes explain removal of history or SQL and fingerprints', async () => {
		const { options, confirmations, settings, run } = setupCommands();
		options.choice = 'Metadata Only';
		await run(NYALA_QUERY_HISTORY_PRIVACY_COMMAND_ID);
		assert.match(String(confirmations[0].detail), /fingerprints/i);
		options.choice = 'Off';
		await run(NYALA_QUERY_HISTORY_PRIVACY_COMMAND_ID);
		assert.match(String(confirmations[1].detail), /favorites/i);
		assert.deepStrictEqual(settings.map(args => args[1]), ['metadata', 'off']);
	});

	test('search includes local date, state, fingerprint, escaped SQL and current profile labels, without connecting', async () => {
		const { picker, changes, profiles, connections, history, run } = setupCommands();
		await run(NYALA_QUERY_HISTORY_COMMAND_ID);
		const [a, b] = picker.items;
		assert.deepStrictEqual([picker.matchOnDescription, picker.matchOnDetail, picker.sortByLabel, a.label, a.description],
			[true, true, false, 'MySQL · shop \\$(star)', '2026-01-02 03:04:05 · Completed · Statement · 15 ms']);
		assert.ok(a.detail?.includes(`Fingerprint ${fingerprint}`) && a.detail.includes('\\$(gear)'));
		assert.match(b.description!, /Interrupted/);
		connections[0] = { ...connections[0], profile: { ...connections[0].profile, displayName: 'renamed' } };
		profiles.fire();
		assert.strictEqual(picker.items[0].label, 'MySQL · renamed');
		history.mode = 'metadata';
		changes.fire();
		assert.ok(!JSON.stringify(picker.items).includes('gear') && !JSON.stringify(picker.items).includes(fingerprint));
		history.mode = 'off';
		changes.fire();
		assert.deepStrictEqual(picker.items.map(item => item.label), ['Query history is off']);
		picker.value = 'private search';
		picker.hide();
		assert.strictEqual(picker.value, '');
		assert.ok(!changes.hasListeners() && !profiles.hasListeners());
	});

	test('favorites filter and individual delete keep the picker open without changing privacy', async () => {
		const { picker, history, settings, run } = setupCommands();
		await run(NYALA_QUERY_HISTORY_COMMAND_ID);
		picker.button('Show Favorites');
		assert.deepStrictEqual(picker.items.map(item => item.id), ['h_2']);
		picker.button('Remove from Favorites', picker.items[0]);
		assert.strictEqual(picker.items[0].label, 'No favorites yet');
		picker.button('Show All Queries');
		picker.button('Add to Favorites', picker.items[0]);
		picker.button('Delete History Entry', picker.items[1]);
		assert.deepStrictEqual(history.entries, [{ ...first, favorite: true }]);
		assert.deepStrictEqual(settings, []);
		picker.hide();
	});

	test('accept opens a plain-text detail without replay and a privacy downgrade closes it', async () => {
		const { picker, details, changes, history, run } = setupCommands();
		await run(NYALA_QUERY_HISTORY_COMMAND_ID);
		picker.selectedItems = [picker.items[0]];
		picker.accepted.fire({ inBackground: false });
		assert.strictEqual(details[0].message, 'Query Details');
		assert.ok(typeof details[0].detail === 'string' && details[0].detail.includes(`Fingerprint ${fingerprint} · ${first.text}`));
		assert.strictEqual(details[0].token?.isCancellationRequested, false);
		history.mode = 'metadata';
		changes.fire();
		assert.strictEqual(details[0].token?.isCancellationRequested, true);
	});

	test('clear all requires confirmation, includes favorites and leaves settings unchanged', async () => {
		const { history, options, confirmations, settings, run } = setupCommands();
		options.confirmed = false;
		await run(NYALA_CLEAR_QUERY_HISTORY_COMMAND_ID);
		assert.strictEqual(history.entries.length, 2);
		assert.match(String(confirmations[0].detail), /favorites/i);
		options.confirmed = true;
		await run(NYALA_CLEAR_QUERY_HISTORY_COMMAND_ID);
		assert.deepStrictEqual([history.entries, history.mode, settings], [[], 'redacted', []]);
	});
});
