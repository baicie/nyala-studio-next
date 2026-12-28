/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Native PostgreSQL smoke. Use only pg-fixture.sh's disposable loopback server.
// node --experimental-strip-types scripts/nyala/smoke-postgres.ts --fixture <dir> [--app <Nyala Studio.app>] [--port <cdp port>] [--evidence <new dir>]
// No screenshots, Playwright tracing or credential arguments. psql is used only to interrupt
// the test tab's tagged session. All user queries go through the native workbench and Rust.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { checkNetworkObject, checkNetworkParameters } from './smoke-catalog.ts';
import { checkNetworkAssistant, checkNetworkScript } from './smoke-workbench.ts';
import {
	api, cancelRead, check, complete, connectionRow, execute, executeCurrent, expand, expectResult, explain, exportResults,
	focusEditor, modifier, networkSmoke, pickTreeAction, replaceEditorText,
	selectConnection, texts, TREE_ROW, until, type ISmokeConnection, type ISmokeContext, type ISmokeExecution
} from './smoke-sql.ts';

const { fixture, dbPort, evidenceDir, step, run } = networkSmoke('PostgreSQL', import.meta.filename);

async function readMarker(page: Page, tab: ISmokeContext, value: string): Promise<void> {
	await execute(page, tab, 'SELECT label FROM public.source_marker;');
	await expectResult(page, 'label', value);
	check(await page.locator('.nyala-results-source').textContent() === tab.connectionName, 'Wrong result label');
}

/** Match this smoke's specific session AND active statement on the pinned disposable cluster. */
async function interrupt(page: Page, tab: ISmokeContext): Promise<string> {
	await execute(page, tab, 'SELECT pg_backend_pid() AS pid;');
	await until('backend column', async () => (await texts(page, '.nyala-results-column'))[0] === 'pid');
	const pid = (await texts(page, '.nyala-results-cell'))[0];
	check(/^\d+$/.test(pid), 'Invalid test backend id');
	const tag = 'nyala_disconnect_' + randomBytes(8).toString('hex');
	const sql = `SELECT 1 AS ${tag} FROM pg_sleep(20);`;
	await replaceEditorText(page, sql);
	await page.keyboard.press(`${modifier}+Enter`);
	const record = () => api<ISmokeExecution>(page, 'execution', [tab.queryId]);
	const running = await until('the tagged long query', async () => {
		const value = await record();
		return value.sql === sql && value.state === 'running' && value;
	}, 7_000);
	const psql = join(process.env['PG_BINDIR'] ?? '/opt/homebrew/opt/postgresql@17/bin', 'psql');
	await until('the fixture backend to accept termination', async () => {
		const killed = spawnSync(psql, ['-XwAt', '-h', '127.0.0.1', '-p', dbPort, '-U', 'nyala_reader_b', '-d', 'nyala_b', '-c',
			`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid = ${pid} AND datname = current_database() AND usename = current_user AND state = 'active' AND position('${tag}' in query) > 0`],
		{ encoding: 'utf8', timeout: 3_000, env: { LC_ALL: 'C', PGPASSFILE: join(fixture, 'pgpass'), PGSSLMODE: 'verify-full', PGSSLROOTCERT: join(fixture, 'cluster/server.crt') } });
		return killed.status === 0 && killed.stdout.trim() === 't';
	}, 6_000);
	await until('an interrupted terminal state without retry', async () => {
		const value = await record();
		return value.requestId === running.requestId && value.state === 'unknown';
	}, 10_000);
	return running.requestId;
}

async function exercise(page: Page, a: ISmokeConnection, b: ISmokeConnection): Promise<void> {
	const connections = () => api<ISmokeConnection[]>(page, 'connections');
	const contexts = () => api<ISmokeContext[]>(page, 'contexts');
	const bound = (connection: ISmokeConnection) => until('query tab bound to its database', async () =>
		(await contexts()).find(c => c.profileId === connection.profileId && c.canExecute));
	await step('Browse permitted schemas, tables, views, indexes and columns', async () => {
		await expand(page, a.displayName);
		await connectionRow(page, 'analytics');
		await expand(page, 'public');
		await expand(page, 'Tables');
		await expand(page, 'source_marker');
		await connectionRow(page, 'label');
		await expand(page, 'Views');
		await connectionRow(page, 'marker_view');
		await expand(page, 'Indexes');
		await connectionRow(page, 'source_marker_label_idx');
		const names = await texts(page, TREE_ROW + ' .label-name');
		check(!names.some(n => ['hidden', 'restricted_marker'].includes(n.trim())), 'Inaccessible catalog entries are visible');
		await checkNetworkObject(page);
	});
	const tabA = await step('Generate a schema-qualified statement and wait for manual execution', async () => {
		await pickTreeAction(page, 'source_marker', 'Generate SELECT');
		const tab = await bound(a);
		check(!(await api<ISmokeExecution[]>(page, 'executions')).length, 'Generated SQL ran automatically');
		await focusEditor(page);
		await executeCurrent(page, tab, 'SELECT * FROM "public"."source_marker";');
		await expectResult(page, 'label', 'A');
		await expand(page, a.displayName, false);
		return tab;
	});
	const tabB = await step('Keep same-name tables and results separate across tabs', async () => {
		await pickTreeAction(page, b.displayName, 'New Query');
		const tab = await bound(b);
		check(tabA.queryId !== tab.queryId, 'Databases share a tab');
		await readMarker(page, tab, 'B');
		const tabs = page.locator('.part.editor .tab .label-name');
		await tabs.filter({ hasText: /^source_marker$/ }).click();
		await expectResult(page, 'label', 'A');
		await tabs.filter({ hasText: /^Query 1$/ }).click();
		await expectResult(page, 'label', 'B');
		return tab;
	});
	await step('Accept schema and alias completions from the bound database only', async () => {
		await complete(page, tabB, 'SELECT * FROM analytics.', ';', 'events', 'SELECT * FROM analytics."events";');
		await expectResult(page, 'id', '9223372036854775807');
		const tabs = page.locator('.part.editor .tab .label-name');
		await tabs.filter({ hasText: /^source_marker$/ }).click();
		await complete(page, tabA, 'SELECT m.', ' FROM public.completion_probe AS m;', 'only_a_marker',
			'SELECT m."only_a_marker" FROM public.completion_probe AS m;', 'only_b_marker');
		await expectResult(page, 'only_a_marker', 'A');
		await tabs.filter({ hasText: /^Query 1$/ }).click();
		await complete(page, tabB, 'SELECT m.', ' FROM public.completion_probe AS m;', 'only_b_marker',
			'SELECT m."only_b_marker" FROM public.completion_probe AS m;', 'only_a_marker');
		await expectResult(page, 'only_b_marker', 'B');
		await checkNetworkParameters(page, tabB, 'postgresql');
	});
	await step('Explain a slow SELECT without running it and reject a write plan', async () => {
		await explain(page, tabB, 'SELECT pg_sleep(20) FROM public.source_marker;');
		const plan = page.locator('.nyala-explain-plan .nyala-plan-node');
		await plan.filter({ hasText: /Seq Scan/ }).first().waitFor({ timeout: 7_000 });
		await explain(page, tabB, 'UPDATE public.source_marker SET label = \'changed\';', /read.only/i);
		await plan.first().waitFor({ state: 'hidden', timeout: 5_000 });
	});
	await step('P5 static plan, selected schema and privacy boundary', () => checkNetworkAssistant(page, tabB));
	await step('P7 sequential script, result tabs and write refusal', () => checkNetworkScript(page, tabB));
	await step('Keep bigint, numeric, leap day and UTC timestamp exact', async () => {
		await execute(page, tabB, 'SELECT id, amount, born, seen_at FROM analytics.events;');
		await expectResult(page, 'id', '9223372036854775807');
		const cells = await texts(page, '.nyala-results-cell');
		check(cells.join('|') === '9223372036854775807|123456789012345678901.1234567890|2024-02-29|2024-02-29T09:30:00Z', 'Incorrect typed values');
	});
	await step('Page a PostgreSQL result without re-executing the query', async () => {
		await execute(page, tabB, 'SELECT generate_series(1, 105) AS n;');
		await expectResult(page, 'n', '1');
		const execution = () => api<ISmokeExecution>(page, 'execution', [tabB.queryId]);
		const requestId = (await execution()).requestId;
		await page.getByRole('button', { name: 'Next Page', exact: true }).click({ timeout: 7_000 });
		await until('row 105', async () => (await texts(page, '.nyala-results-cell')).at(-1) === '105', 8_000);
		check((await execution()).requestId === requestId, 'Paging triggered a new query');
	});
	await step('Export all 4501 typed rows to CSV and JSON from page one without replay', () => exportResults(page, tabB, evidenceDir, 'postgresql'));
	await step('Deny writes and restricted reads without breaking the session', async () => {
		await execute(page, tabB, 'UPDATE public.source_marker SET label = \'changed\';', /read.only/i);
		await execute(page, tabB, 'SELECT * FROM public.restricted_marker;', /permission|privilege/i);
		await readMarker(page, tabB, 'B');
	});
	await step('Cancel a running PostgreSQL statement and query again', async () => {
		await cancelRead(page, tabB, false);
		await readMarker(page, tabB, 'B');
	});
	await step('Interrupt fixture B only and reconnect explicitly without replay', async () => {
		const requestId = await interrupt(page, tabB);
		const status = async () => (await connections()).find(c => c.profileId === b.profileId)?.status;
		await until('lost connection and unbound query tab B', async () =>
			await status() === 'lost' && (await contexts()).some(c => c.queryId === tabB.queryId && !c.profileId && !c.canExecute));
		check((await connections()).find(c => c.profileId === a.profileId)?.status === 'connected', 'Disruption affected the other connection');
		await pickTreeAction(page, b.displayName, 'Connect');
		await until('reconnected profile B', async () => await status() === 'connected');
		await selectConnection(page, b.displayName);
		check((await bound(b)).queryId === tabB.queryId, 'Lost original tab on reconnect');
		const last = await api<ISmokeExecution | undefined>(page, 'execution', [tabB.queryId]);
		check(!last || last.requestId === requestId && last.state === 'unknown', 'Reconnected query was replayed');
		await readMarker(page, tabB, 'B');
	});
}

await run(exercise);
