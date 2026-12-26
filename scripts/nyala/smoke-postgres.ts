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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Page } from 'playwright-core';
import {
	api, check, checkExecution, connectionRow, execute, executeCurrent, expand, expectResult, focusEditor,
	modifier, networkSmoke, pickTreeAction, QUICK_INPUT, replaceEditorText, ROW_LABEL, runCommand,
	selectConnection, texts, TREE_ROW, until, type ISmokeConnection, type ISmokeContext, type ISmokeExecution
} from './smoke-sql.ts';

const { fixture, dbPort, evidenceDir, step, run } = networkSmoke('PostgreSQL', import.meta.filename);

async function complete(page: Page, tab: ISmokeContext, prefix: string, suffix: string, label: string, forbidden?: string): Promise<void> {
	// Place the caret between the qualifier and the rest of the statement.
	await replaceEditorText(page, suffix);
	await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home');
	await page.keyboard.insertText(prefix);
	await page.keyboard.press('Control+Space');
	const labels = '.suggest-widget.visible .monaco-list-row .label-name';
	const names = await until(`completion '${label}'`, async () => {
		const items = await texts(page, labels);
		return items.includes(label) && items;
	}, 10_000);
	check(!forbidden || !names.includes(forbidden), 'Column from the other database was offered');
	await page.locator(labels).nth(names.indexOf(label)).click({ timeout: 5_000 });
	// Execute the actual editor buffer, including the quoted identifier inserted by Monaco.
	await executeCurrent(page, tab, `${prefix}"${label}"${suffix}`);
}

async function explain(page: Page, tab: ISmokeContext, sql: string, error?: RegExp): Promise<void> {
	await replaceEditorText(page, sql);
	const record = () => api<ISmokeExecution>(page, 'execution', [tab.queryId]);
	const previous = await record();
	await runCommand(page, 'Nyala: Explain Query');
	const result = await until('a terminal EXPLAIN request', async () => {
		const next = await record();
		return next.requestId !== previous.requestId && ['completed', 'failed'].includes(next.state) && next;
	}, 10_000);
	check(result.mode === 'explain', 'Expected an EXPLAIN request');
	checkExecution(result, tab, sql, error);
}

async function readMarker(page: Page, tab: ISmokeContext, value: string): Promise<void> {
	await execute(page, tab, 'SELECT label FROM public.source_marker;');
	await expectResult(page, 'label', value);
	check(await page.locator('.nyala-results-source').textContent() === tab.connectionName, 'Wrong result label');
}

async function saveExport(page: Page, directory: string, extension: 'csv' | 'json'): Promise<string> {
	const file = join(directory, 'complete.' + extension);
	const entry = 'existing.' + extension;
	writeFileSync(join(directory, entry), '');
	await page.getByRole('button', { name: 'Export ' + extension.toUpperCase(), exact: true }).click({ timeout: 7_000 });
	const input = page.locator(QUICK_INPUT);
	await until('the export picker default filename', async () =>
		(await input.inputValue({ timeout: 800 })).endsWith('nyala-result.' + extension), 7_000);
	await input.fill(file);
	// Wait for the asynchronous folder switch before confirming the new filename.
	await until('the isolated export folder', async () =>
		await input.inputValue({ timeout: 800 }) === file && (await texts(page, ROW_LABEL)).includes(entry), 6_000);
	await page.keyboard.press('Enter');
	await input.waitFor({ state: 'hidden', timeout: 5_000 });
	return until('the completed ' + extension + ' file', async () => existsSync(file) && readFileSync(file, 'utf8'), 15_000);
}

async function exportResults(page: Page, tab: ISmokeContext): Promise<void> {
	const directory = join(evidenceDir, 'exports');
	mkdirSync(directory);
	const length = 4501;
	const id = '9223372036854775807';
	// now() is stable inside this transaction. A silent re-execution would produce a different stamp.
	await execute(page, tab, `SELECT n AS row_no, now()::text AS stamp, ${id}::bigint AS id, E'=x,"雪"\\ny' AS note, NULL::text AS missing FROM generate_series(1, ${length}) AS n ORDER BY n;`);
	await expectResult(page, 'row_no', '1');
	const stamp = (await texts(page, '.nyala-results-cell'))[1];
	check(/^\d{4}-\d{2}-\d{2} /.test(stamp), 'Missing transaction timestamp');
	const record = () => api<ISmokeExecution>(page, 'execution', [tab.queryId]);
	const before = await record();
	const firstPage = async () => {
		const current = await record();
		check(current.requestId === before.requestId && current.resultIds[0] === before.resultIds[0], 'Export replaced the original query or result');
		check(/Rows 1–100\b/.test((await texts(page, '.nyala-results-status'))[0]), 'Expected only the first page in the grid');
	};
	await firstPage();
	const csv = await saveExport(page, directory, 'csv');
	const lines = Array.from({ length }, (_, i) => `${i + 1},"${stamp}",${id},"'=x,""雪""\ny",\r\n`);
	check(csv === '"row_no","stamp","id","note","missing"\r\n' + lines.join(''), 'CSV rows, escaping or formula protection changed');
	await firstPage();
	const json = JSON.parse(await saveExport(page, directory, 'json'));
	const columns = [['row_no', 'int4'], ['stamp', 'text'], ['id', 'int8'], ['note', 'text'], ['missing', 'text']]
		.map(([name, nativeType], ordinal) => ({ ordinal, name, nativeType }));
	const rows = Array.from({ length }, (_, i) => [
		{ type: 'int64', text: String(i + 1) }, { type: 'string', value: stamp }, { type: 'int64', text: id },
		{ type: 'string', value: '=x,"雪"\ny' }, { type: 'null' },
	]);
	check(isDeepStrictEqual(json, { columns, rows }), 'JSON metadata or tagged rows changed');
	await firstPage();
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
		await complete(page, tabB, 'SELECT * FROM analytics.', ';', 'events');
		await expectResult(page, 'id', '9223372036854775807');
		const tabs = page.locator('.part.editor .tab .label-name');
		await tabs.filter({ hasText: /^source_marker$/ }).click();
		await complete(page, tabA, 'SELECT m.', ' FROM public.completion_probe AS m;', 'only_a_marker', 'only_b_marker');
		await expectResult(page, 'only_a_marker', 'A');
		await tabs.filter({ hasText: /^Query 1$/ }).click();
		await complete(page, tabB, 'SELECT m.', ' FROM public.completion_probe AS m;', 'only_b_marker', 'only_a_marker');
		await expectResult(page, 'only_b_marker', 'B');
	});
	await step('Explain a slow SELECT without running it and reject a write plan', async () => {
		await explain(page, tabB, 'SELECT pg_sleep(20) FROM public.source_marker;');
		const plan = page.locator('.nyala-explain-plan .nyala-plan-node');
		await plan.filter({ hasText: /Seq Scan/ }).first().waitFor({ timeout: 7_000 });
		await explain(page, tabB, 'UPDATE public.source_marker SET label = \'changed\';', /read.only/i);
		await plan.first().waitFor({ state: 'hidden', timeout: 5_000 });
	});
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
	await step('Export all 4501 typed rows to CSV and JSON from page one without replay', () => exportResults(page, tabB));
	await step('Deny writes and restricted reads without breaking the session', async () => {
		await execute(page, tabB, 'UPDATE public.source_marker SET label = \'changed\';', /read.only/i);
		await execute(page, tabB, 'SELECT * FROM public.restricted_marker;', /permission|privilege/i);
		await readMarker(page, tabB, 'B');
	});
	await step('Cancel a running PostgreSQL statement and query again', async () => {
		await replaceEditorText(page, 'SELECT 1 FROM pg_sleep(20);');
		await page.keyboard.press(`${modifier}+Enter`);
		await page.getByRole('button', { name: 'Cancel Query', exact: true }).click({ timeout: 7_000 });
		await until('confirmed cancellation', async () => (await api<ISmokeExecution>(page, 'execution', [tabB.queryId])).state === 'cancelled', 10_000);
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
