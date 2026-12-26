/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Optional SQLite checks span the normal SQL workflow's existing reloads.
import type { Page } from 'playwright-core';
import { api, check, executeAndWait, modifier, pick, QUICK_INPUT, replaceEditorText, ROW_LABEL, runCommand, texts, until, type ISmokeExecution } from './smoke-sql.ts';

const rows = '.quick-input-widget .quick-input-list .monaco-list-row';
type Privacy = 'Off' | 'Metadata Only' | 'Redacted SQL';

async function open(page: Page, privacy: Privacy): Promise<void> {
	await runCommand(page, 'Nyala: Query History');
	await page.locator('.quick-input-widget .quick-input-title').filter({ hasText: 'Query History · ' + privacy }).waitFor({ timeout: 5_000 });
}

async function dismiss(page: Page): Promise<void> {
	await page.keyboard.press('Escape');
	await page.locator(QUICK_INPUT).waitFor({ state: 'hidden', timeout: 5_000 });
}

async function confirm(page: Page, button: string): Promise<void> {
	const dialog = page.locator('.monaco-dialog-box');
	await dialog.locator('.monaco-button').filter({ hasText: new RegExp('^' + button + '$') }).click({ timeout: 6_000 });
	await dialog.waitFor({ state: 'hidden', timeout: 5_000 });
}

async function privacyMode(page: Page, mode: Privacy, cancel = false): Promise<void> {
	await runCommand(page, 'Nyala: Query History Privacy');
	await pick(page, mode);
	await confirm(page, cancel ? 'Cancel' : mode === 'Off' ? 'Turn Off' : 'Save ' + mode);
}

async function empty(page: Page, mode: Privacy): Promise<void> {
	await open(page, mode);
	const label = mode === 'Off' ? 'Query history is off' : 'No queries recorded';
	await until('no retained queries', async () => (await texts(page, ROW_LABEL)).join('') === label, 5_000);
	await dismiss(page);
}

async function filter(page: Page, value: string, count: number): Promise<string[]> {
	await page.locator(QUICK_INPUT).fill(value);
	return until('the expected number of history matches', async () => {
		const matches = await texts(page, rows);
		return matches.length === count ? matches : undefined;
	}, 5_000);
}

async function button(page: Page, title: string): Promise<void> {
	await page.locator('.quick-input-widget').getByRole('button', { name: title, exact: true }).first().click({ timeout: 5_000 });
}

export async function recordHistory(page: Page, queryId: string): Promise<string> {
	await empty(page, 'Off');
	await privacyMode(page, 'Redacted SQL', true);
	await empty(page, 'Off');
	await privacyMode(page, 'Redacted SQL');
	await empty(page, 'Redacted SQL');
	let previous = (await api<ISmokeExecution>(page, 'execution', [queryId])).requestId;
	for (const alias of ['history_probe', 'history_discard']) {
		await replaceEditorText(page, `SELECT label AS ${alias} FROM source_marker WHERE 'hidden-history-value' <> '';`);
		const record = await executeAndWait(page, queryId, previous, `${modifier}+Enter`);
		check(record.state === 'completed', 'History probe could not read the fixture');
		previous = record.requestId;
	}
	await replaceEditorText(page, 'SELECT label FROM source_marker;');
	await open(page, 'Redacted SQL');
	const lines = await filter(page, 'history_probe', 1);
	const fingerprint = /[0-9a-f]{40}/.exec(lines[0])?.[0];
	const date = /\d{4}-\d{2}-\d{2}/.exec(lines[0])?.[0];
	check(fingerprint && date && lines[0].includes('history_probe') && !lines[0].includes('hidden-history-value'), 'Expected a redacted entry with a date and fingerprint');
	await filter(page, date, 2);
	await filter(page, fingerprint, 1);
	await button(page, 'Add to Favorites');
	await filter(page, '', 2);
	await button(page, 'Show Favorites');
	await until('the favorite query', async () => {
		const matches = await texts(page, rows);
		return matches.length === 1 && matches[0].includes('history_probe');
	}, 5_000);
	await button(page, 'Show All Queries');
	await filter(page, 'history_discard', 1);
	await button(page, 'Delete History Entry');
	await until('single history removal', async () => !(await texts(page, ROW_LABEL)).length, 5_000);
	await dismiss(page);
	await runCommand(page, 'Nyala: Clear Query History');
	await confirm(page, 'Cancel');
	await open(page, 'Redacted SQL');
	await filter(page, 'history_probe', 1);
	await dismiss(page);
	check((await api<ISmokeExecution>(page, 'execution', [queryId])).requestId === previous, 'Managing the history replayed SQL');
	return 'off by default, opt-in confirmed, date and fingerprint match, favorite retained, other query removed, clearing cancelled';
}

export async function restoreHistory(page: Page): Promise<string> {
	await open(page, 'Redacted SQL');
	await filter(page, 'history_discard', 0);
	await filter(page, 'history_probe', 1);
	await button(page, 'Show Favorites');
	await page.locator('.quick-input-widget .quick-input-title').filter({ hasText: 'Favorites' }).waitFor({ timeout: 5_000 });
	check((await texts(page, rows)).some(item => item.includes('history_probe')), 'Favorite missing after reload');
	await dismiss(page);
	await privacyMode(page, 'Metadata Only');
	await open(page, 'Metadata Only');
	await button(page, 'Show Favorites');
	const items = await filter(page, '', 1);
	check(items[0].includes('SQLite') && !/history_probe|[0-9a-f]{40}/.test(items[0]), 'Metadata still contains SQL or its fingerprint');
	await dismiss(page);
	await runCommand(page, 'Nyala: Clear Query History');
	await confirm(page, 'Clear History');
	await empty(page, 'Metadata Only');
	check(!(await api<ISmokeExecution[]>(page, 'executions')).length, 'Restoring history executed SQL');
	return 'favorite restored without replay, downgrade removes SQL, clear includes favorites and keeps the mode';
}

export async function disableHistory(page: Page): Promise<string> {
	await open(page, 'Metadata Only');
	const lines = await filter(page, '', 2);
	check(lines.every(line => line.includes('Completed') && !/source_marker|[0-9a-f]{40}/.test(line)), 'New metadata includes SQL');
	await dismiss(page);
	await privacyMode(page, 'Off');
	await empty(page, 'Off');
	return 'two metadata-only reads on different connections, turned off and removed history';
}

export async function verifyHistoryOff(page: Page): Promise<string> {
	await empty(page, 'Off');
	await privacyMode(page, 'Metadata Only');
	await empty(page, 'Metadata Only');
	await privacyMode(page, 'Off');
	return 'disabled across reloads, no history restored on opt-in';
}
