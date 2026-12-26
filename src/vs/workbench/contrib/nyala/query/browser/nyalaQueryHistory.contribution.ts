/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { escapeIcons } from '../../../../../base/common/iconLabels.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { ThemeIcon } from '../../../../../base/common/themables.js';
import { localize, localize2 } from '../../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { ConfigurationTarget, IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { ConfigurationScope, Extensions, IConfigurationRegistry } from '../../../../../platform/configuration/common/configurationRegistry.js';
import { ContextKeyExpr } from '../../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IQuickInputButton, IQuickInputService, IQuickPickItem } from '../../../../../platform/quickinput/common/quickInput.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { INyalaConnectionService, networkDriverName } from '../../connections/common/nyalaConnectionService.js';
import { INyalaHistoryEntry, INyalaQueryHistoryService, NYALA_QUERY_HISTORY_MODE_SETTING, NyalaHistoryMode } from '../common/nyalaQueryHistory.js';
import { NYALA_QUERY_SCHEME } from '../common/nyalaQueryResource.js';

export const NYALA_QUERY_HISTORY_COMMAND_ID = 'nyala.query.history';
export const NYALA_QUERY_HISTORY_PRIVACY_COMMAND_ID = 'nyala.query.historyPrivacy';
export const NYALA_CLEAR_QUERY_HISTORY_COMMAND_ID = 'nyala.query.clearHistory';

const modes = [
	{ mode: 'off', label: localize('nyala.history.off', "Off"), detail: localize('nyala.history.offHint', "Stop recording and delete this workspace's history, including favorites.") },
	{ mode: 'metadata', label: localize('nyala.history.metadata', "Metadata Only"), detail: localize('nyala.history.metadataHint', "Keep connection references, dates, duration, driver, mode and status. Remove saved SQL and fingerprints.") },
	{ mode: 'redacted', label: localize('nyala.history.redacted', "Redacted SQL"), detail: localize('nyala.history.redactedHint', "Also keep redacted SQL and fingerprints. Database and object names may be sensitive.") }
] as const;
const limits = localize('nyala.history.limits', "History stays on this computer, separate for each workspace. Up to 30 days, 500 entries or 1 MiB, including favorites. Results and credentials are never saved.");

Registry.as<IConfigurationRegistry>(Extensions.Configuration).registerConfiguration({
	id: 'nyala',
	title: localize('nyala.history.settings', "Nyala"),
	properties: {
		[NYALA_QUERY_HISTORY_MODE_SETTING]: {
			type: 'string', default: 'off', scope: ConfigurationScope.MACHINE, ignoreSync: true, disallowConfigurationDefault: true,
			enum: modes.map(item => item.mode),
			enumDescriptions: modes.map(item => item.detail),
			description: localize('nyala.history.setting', "Choose how much query history to save. Redacted SQL may still contain sensitive names. Turning this off clears history in the current workspace. {0}", limits),
		},
	},
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: NYALA_QUERY_HISTORY_PRIVACY_COMMAND_ID,
			title: localize2('nyala.history.privacy', "Nyala: Query History Privacy"),
			f1: true,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const history = accessor.get(INyalaQueryHistoryService);
		const input = accessor.get(IQuickInputService);
		const dialogs = accessor.get(IDialogService);
		const settings = accessor.get(IConfigurationService);
		const notifications = accessor.get(INotificationService);
		const choice = await input.pick([...modes], {
			title: localize('nyala.history.privacyTitle', "Query History Privacy"),
			placeHolder: localize('nyala.history.privacyPlaceholder', "Choose what to save on this computer"),
			activeItem: modes.find(item => item.mode === history.mode),
		});
		if (!choice || choice.mode === history.mode) {
			return;
		}
		const { confirmed } = await dialogs.confirm({
			type: 'warning', custom: true,
			message: localize('nyala.history.confirmMode', "Change query history privacy to {0}?", choice.label),
			detail: localize('nyala.history.confirmDetail', "{0}\n\n{1}", choice.detail, limits),
			primaryButton: choice.mode === 'off' ? localize('nyala.history.turnOff', "Turn Off")
				: choice.mode === 'metadata' ? localize('nyala.history.saveMetadata', "Save Metadata Only")
					: localize('nyala.history.saveSQL', "Save Redacted SQL"),
		});
		if (confirmed) {
			try {
				await settings.updateValue(NYALA_QUERY_HISTORY_MODE_SETTING, choice.mode, ConfigurationTarget.USER_LOCAL);
			} catch {
				notifications.error(localize('nyala.history.saveFailed', "Could not change query history privacy. Check your local user settings."));
			}
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: NYALA_CLEAR_QUERY_HISTORY_COMMAND_ID,
			title: localize2('nyala.history.clear', "Nyala: Clear Query History"),
			f1: true,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const history = accessor.get(INyalaQueryHistoryService);
		const notifications = accessor.get(INotificationService);
		const { confirmed } = await accessor.get(IDialogService).confirm({
			type: 'warning', custom: true,
			message: localize('nyala.history.confirmClear', "Delete all query history for this workspace?"),
			detail: localize('nyala.history.clearDetail', "This permanently removes every entry, including favorites. Your privacy setting stays the same."),
			primaryButton: localize('nyala.history.clearButton', "Clear History"),
		});
		if (confirmed) {
			history.clear();
			notifications.info(localize('nyala.history.cleared', "Query history cleared for this workspace."));
		}
	}
});

const states: Record<INyalaHistoryEntry['state'], string> = {
	running: localize('nyala.history.running', "Running"),
	interrupted: localize('nyala.history.interrupted', "Interrupted"),
	completed: localize('nyala.history.completed', "Completed"),
	failed: localize('nyala.history.failed', "Failed"),
	cancelled: localize('nyala.history.cancelled', "Cancelled"),
	unknown: localize('nyala.history.unknown', "Unknown"),
};
const actions: Record<INyalaHistoryEntry['mode'], string> = {
	statement: localize('nyala.history.statement', "Statement"),
	selection: localize('nyala.history.selection', "Selection"),
	script: localize('nyala.history.script', "Script"),
	explain: localize('nyala.history.explain', "Explain"),
};

function localTimestamp(timestamp: number): string {
	const date = new Date(timestamp);
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function historyLabel(entry: INyalaHistoryEntry, profileName: string | undefined, mode: NyalaHistoryMode) {
	const driver = entry.driver === 'sqlite' ? 'SQLite' : networkDriverName(entry.driver);
	const label = localize('nyala.history.profile', "{0} · {1}", driver, profileName ?? localize('nyala.history.missing', "Unavailable connection"));
	const parts = [localTimestamp(entry.startedAt), states[entry.state], actions[entry.mode]];
	if (entry.elapsedMs !== undefined) {
		parts.push(localize('nyala.history.duration', "{0} ms", entry.elapsedMs));
	}
	const fingerprint = mode === 'redacted' && entry.fingerprint ? localize('nyala.history.fingerprint', "Fingerprint {0}", entry.fingerprint) : undefined;
	const detail = mode === 'redacted' ? [fingerprint, entry.text].filter(Boolean).join(' · ') : '';
	return { label, description: parts.join(' · '), detail };
}

const addFavorite: IQuickInputButton = { iconClass: ThemeIcon.asClassName(Codicon.starEmpty), tooltip: localize('nyala.history.star', "Add to Favorites") };
const removeFavorite: IQuickInputButton = { iconClass: ThemeIcon.asClassName(Codicon.starFull), tooltip: localize('nyala.history.unstar', "Remove from Favorites"), alwaysVisible: true };
const deleteEntry: IQuickInputButton = { iconClass: ThemeIcon.asClassName(Codicon.trash), tooltip: localize('nyala.history.delete', "Delete History Entry") };
const showFavorites: IQuickInputButton = { iconClass: ThemeIcon.asClassName(Codicon.starEmpty), tooltip: localize('nyala.history.favorites', "Show Favorites") };
const showAll: IQuickInputButton = { iconClass: ThemeIcon.asClassName(Codicon.starFull), tooltip: localize('nyala.history.all', "Show All Queries") };
const privacy: IQuickInputButton = { iconClass: ThemeIcon.asClassName(Codicon.settingsGear), tooltip: localize('nyala.history.configure', "Query History Privacy") };
const clear: IQuickInputButton = { iconClass: ThemeIcon.asClassName(Codicon.clearAll), tooltip: localize('nyala.history.clearAll', "Clear Query History") };

/** Use plain detail text. Dialog titles may be traced, so they must never include any entry data. */
async function showDetails(dialogs: IDialogService, history: INyalaQueryHistoryService, entry: INyalaHistoryEntry, profileName?: string): Promise<void> {
	const mode = history.mode;
	const { label, description, detail } = historyLabel(entry, profileName, mode);
	const source = new CancellationTokenSource();
	const listener = history.onDidChange(() => {
		if (history.mode !== mode || !history.entries.some(candidate => candidate.id === entry.id)) {
			source.cancel();
		}
	});
	try {
		await dialogs.prompt({
			type: 'info', custom: true, token: source.token,
			message: localize('nyala.history.details', "Query Details"),
			detail: [label, description, detail].filter(Boolean).join('\n\n'),
			buttons: [{ label: localize('nyala.history.close', "Close"), run: () => undefined }],
		});
	} finally {
		listener.dispose();
		source.dispose();
	}
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: NYALA_QUERY_HISTORY_COMMAND_ID,
			title: localize2('nyala.history.open', "Nyala: Query History"),
			icon: Codicon.history, f1: true,
			menu: { id: MenuId.EditorTitle, when: ContextKeyExpr.equals('resourceScheme', NYALA_QUERY_SCHEME), group: 'navigation', order: 9 },
		});
	}

	override run(accessor: ServicesAccessor): void {
		const history = accessor.get(INyalaQueryHistoryService);
		const connections = accessor.get(INyalaConnectionService);
		const dialogs = accessor.get(IDialogService);
		const commands = accessor.get(ICommandService);
		const store = new DisposableStore();
		const picker = store.add(accessor.get(IQuickInputService).createQuickPick<IQuickPickItem>());
		picker.sortByLabel = false;
		picker.matchOnLabelMode = 'contiguous';
		picker.matchOnDescription = picker.matchOnDetail = true;
		picker.placeholder = localize('nyala.history.search', "Search connection, YYYY-MM-DD, driver, status, fingerprint or redacted SQL");
		let favorites = false;
		const refresh = () => {
			const active = picker.activeItems[0]?.id;
			const mode = modes.find(candidate => candidate.mode === history.mode) ?? modes[0];
			picker.title = favorites ? localize('nyala.history.favoritesTitle', "Favorites · {0}", mode.label)
				: localize('nyala.history.title', "Query History · {0}", mode.label);
			picker.buttons = [favorites ? showAll : showFavorites, privacy, clear];
			const profiles = new Map(connections.connections.map(row => [row.profile.profileId, row.profile.displayName]));
			const entries = mode.mode === 'off' ? [] : history.entries;
			const items: IQuickPickItem[] = [];
			for (const entry of entries) {
				if (favorites && !entry.favorite) {
					continue;
				}
				const { label, description, detail } = historyLabel(entry, profiles.get(entry.profileId), mode.mode);
				items.push({
					id: entry.id, label: escapeIcons(label), description, detail: detail ? escapeIcons(detail) : undefined,
					buttons: [entry.favorite ? removeFavorite : addFavorite, deleteEntry],
				});
			}
			if (!items.length) {
				items.push(mode.mode === 'off' ? {
					label: localize('nyala.history.disabled', "Query history is off"),
					description: localize('nyala.history.configureHint', "Press Enter to choose what to record."),
				} : { label: favorites ? localize('nyala.history.noFavorites', "No favorites yet") : localize('nyala.history.empty', "No queries recorded") });
			}
			picker.items = items;
			const selected = active && items.find(item => item.id === active);
			if (selected) {
				picker.activeItems = [selected];
			}
		};
		store.add(history.onDidChange(refresh));
		store.add(connections.onDidChangeConnections(refresh));
		store.add(picker.onDidTriggerItemButton(({ item, button }) => {
			if (!item.id || history.mode === 'off') {
				return;
			}
			if (button === deleteEntry) {
				history.remove(item.id);
			} else if (button === addFavorite || button === removeFavorite) {
				history.toggleFavorite(item.id);
			}
		}));
		store.add(picker.onDidTriggerButton(button => {
			if (button === showFavorites || button === showAll) {
				favorites = button === showFavorites;
				refresh();
			} else if (button === privacy || button === clear) {
				picker.hide();
				void commands.executeCommand(button === privacy ? NYALA_QUERY_HISTORY_PRIVACY_COMMAND_ID : NYALA_CLEAR_QUERY_HISTORY_COMMAND_ID);
			}
		}));
		store.add(picker.onDidAccept(() => {
			const item = picker.selectedItems[0] ?? picker.activeItems[0];
			if (history.mode === 'off') {
				picker.hide();
				void commands.executeCommand(NYALA_QUERY_HISTORY_PRIVACY_COMMAND_ID);
				return;
			}
			const entry = history.entries.find(candidate => candidate.id === item?.id);
			if (entry) {
				const profile = connections.connections.find(row => row.profile.profileId === entry.profileId)?.profile;
				picker.hide();
				void showDetails(dialogs, history, entry, profile?.displayName);
			}
		}));
		// Quick Input reuses its controls. Leave neither a search term nor row contents behind.
		store.add(picker.onWillHide(() => {
			picker.value = '';
			picker.items = [];
		}));
		store.add(picker.onDidHide(() => store.dispose()));
		refresh();
		picker.show();
	}
});
