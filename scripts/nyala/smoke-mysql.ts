/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Native MySQL smoke. Use only mysql-fixture.sh's disposable loopback server.
// node --experimental-strip-types scripts/nyala/smoke-mysql.ts --fixture <dir> [--app <Nyala Studio.app>] [--port <cdp port>] [--evidence <new dir>]

import {
	api, check, connectionRow, execute, executeCurrent, expand, expectResult, focusEditor, modifier,
	networkSmoke, pickTreeAction, replaceEditorText, runCommand, selectConnection, texts, TREE_ROW, until,
	type ISmokeConnection, type ISmokeContext, type ISmokeExecution
} from './smoke-sql.ts';

const { step, run } = networkSmoke('MySQL', import.meta.filename);
const warnings = '.notifications-toasts .notification-list-item-message, .monaco-aria-container [role="alert"]';

await run(async (page, a, b) => {
	const contexts = () => api<ISmokeContext[]>(page, 'contexts');
	const connections = () => api<ISmokeConnection[]>(page, 'connections');
	const bound = (connection: ISmokeConnection) => until('query tab bound to its database', async () =>
		(await contexts()).find(c => c.profileId === connection.profileId && c.canExecute));
	await step('Browse only permitted MySQL databases, tables, views, indexes and columns', async () => {
		await expand(page, a.displayName);
		await expand(page, 'nyala_a');
		await expand(page, 'Tables');
		await connectionRow(page, 'events');
		await expand(page, 'source_marker');
		await connectionRow(page, 'label');
		await expand(page, 'Views');
		await connectionRow(page, 'marker_view');
		await expand(page, 'Indexes');
		await connectionRow(page, 'source_marker.source_marker_label_idx');
		const names = await texts(page, TREE_ROW + ' .label-name');
		check(!names.some(n => ['nyala_b', 'restricted_marker'].includes(n.trim())), 'Inaccessible catalog entries are visible');
	});
	const tabA = await step('Generate backtick-quoted MySQL and wait for manual execution', async () => {
		await pickTreeAction(page, 'source_marker', 'Generate SELECT');
		const tab = await bound(a);
		check(!(await api<ISmokeExecution[]>(page, 'executions')).length, 'Generated SQL ran automatically');
		await focusEditor(page);
		await executeCurrent(page, tab, 'SELECT * FROM `nyala_a`.`source_marker`;');
		await expectResult(page, 'label', 'A');
		await expand(page, a.displayName, false);
		return tab;
	});
	const readMarker = async (tab: ISmokeContext) => {
		await execute(page, tab, 'SELECT label FROM source_marker;');
		await expectResult(page, 'label', 'B');
		check(tab.connectionName === 'MySQL · ' + b.displayName && await page.locator('.nyala-results-source').textContent() === tab.connectionName, 'Wrong MySQL result label');
	};
	const tab = await step('Keep identical table names and their results separate across tabs', async () => {
		await pickTreeAction(page, b.displayName, 'New Query');
		const tabB = await bound(b);
		check(tabA.queryId !== tabB.queryId, 'Databases share a tab');
		await readMarker(tabB);
		const tabs = page.locator('.part.editor .tab .label-name');
		await tabs.filter({ hasText: /^source_marker$/ }).click();
		await expectResult(page, 'label', 'A');
		await tabs.filter({ hasText: /^Query 1$/ }).click();
		await expectResult(page, 'label', 'B');
		return tabB;
	});
	const execution = () => api<ISmokeExecution>(page, 'execution', [tab.queryId]);
	await step('Keep PostgreSQL metadata, plans and exports out of MySQL', async () => {
		const previous = await execution();
		check(!await page.getByRole('button', { name: /^Export (CSV|JSON)$/ }).count(), 'Unexpected export buttons');
		check(!await page.locator('.part.editor .title .codicon-list-tree').count(), 'Unexpected plan button');
		await runCommand(page, 'Nyala: Explain Query');
		await until('PostgreSQL-only warning', async () => (await texts(page, warnings)).some(t => /Explain Query requires a PostgreSQL/.test(t)), 8_000);
		await replaceEditorText(page, 'SELECT * FROM ');
		await page.keyboard.press('Control+Space');
		const labels = '.suggest-widget.visible .monaco-list-row .label-name';
		const names = await until('SQL keyword suggestions', async () => {
			const items = await texts(page, labels);
			return items.some(name => ['AND', 'AS', 'ASC'].includes(name)) && items;
		}, 8_000);
		check(!names.some(name => ['events', 'marker_view', 'nyala_b'].includes(name)), 'Unexpected database suggestions');
		await page.keyboard.press('Escape');
		check((await execution()).requestId === previous.requestId, 'An unsupported command executed SQL');
	});
	await step('Keep bigint, decimal, date and zone-free datetime exact', async () => {
		await execute(page, tab, 'SELECT id, amount, born, seen_at FROM events;');
		await expectResult(page, 'id', '9223372036854775807');
		const cells = await texts(page, '.nyala-results-cell');
		check(cells.join('|') === '9223372036854775807|123456789012345678901.1234567890|2024-02-29|2024-02-29 09:30:00', 'Incorrect typed values');
	});
	await step('Page a MySQL result without re-executing the query', async () => {
		await execute(page, tab, 'WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<105) SELECT n FROM seq ORDER BY n;');
		await expectResult(page, 'n', '1');
		const previous = await execution();
		await page.getByRole('button', { name: 'Next Page', exact: true }).click({ timeout: 7_000 });
		await until('row 105', async () => (await texts(page, '.nyala-results-cell')).at(-1) === '105', 8_000);
		check((await execution()).requestId === previous.requestId, 'Paging triggered a new query');
	});
	await step('Reject scripts, writes and unauthorized reads without breaking the session', async () => {
		const previous = await execution();
		await replaceEditorText(page, 'SELECT 1; SELECT 2;');
		await page.keyboard.press(`${modifier}+Shift+Enter`);
		await until('MySQL script refusal', async () => (await texts(page, warnings))
			.some(t => /MySQL supports one read-only SELECT/.test(t)), 8_000);
		check((await execution()).requestId === previous.requestId, 'A MySQL script reached the runtime');
		await execute(page, tab, 'UPDATE source_marker SET label = \'changed\';', /read.only/i);
		await execute(page, tab, 'SELECT * FROM restricted_marker;', /permission|privilege/i);
		await readMarker(tab);
	});
	await step('Cancel a running MySQL statement and query again', async () => {
		await replaceEditorText(page, 'SELECT SLEEP(20);');
		await page.keyboard.press(`${modifier}+Enter`);
		await page.getByRole('button', { name: 'Cancel Query', exact: true }).click({ timeout: 7_000 });
		await until('confirmed cancellation', async () => (await execution()).state === 'cancelled', 10_000);
		await readMarker(tab);
	});
	await step('Disconnect and reconnect B without replaying the last statement', async () => {
		const previous = await execution();
		const status = async () => (await connections()).find(c => c.profileId === b.profileId)?.status;
		await pickTreeAction(page, b.displayName, 'Disconnect');
		await until('disconnected profile B and unbound tab', async () =>
			await status() === 'disconnected' && (await contexts()).some(c => c.queryId === tab.queryId && !c.profileId && !c.canExecute));
		check((await connections()).find(c => c.profileId === a.profileId)?.status === 'connected', 'Profile A was disconnected');
		await pickTreeAction(page, b.displayName, 'Connect');
		await until('reconnected profile B', async () => await status() === 'connected');
		await selectConnection(page, b.displayName);
		check((await bound(b)).queryId === tab.queryId, 'Lost original tab on reconnect');
		const last = await execution();
		check(!last || last.requestId === previous.requestId, 'MySQL statement was replayed');
		await readMarker(tab);
	});
});
