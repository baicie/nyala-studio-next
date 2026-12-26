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
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import type { Browser, Page } from 'playwright-core';
import {
	api, check, closeWindow, connect, connectionRow, executeAndWait, expectResult, focusEditor,
	isPortOpen, launch, modifier, pick, pickTreeAction, QUICK_INPUT, replaceEditorText, ROW_LABEL, runCommand,
	selectConnection, stop, texts, TREE_ROW, until, whenRestored,
	type ISmokeConnection, type ISmokeContext, type ISmokeExecution
} from './smoke-sql.ts';

const { values } = parseArgs({ options: {
	fixture: { type: 'string' }, app: { type: 'string' }, port: { type: 'string' }, evidence: { type: 'string' }
} });
check(values.fixture, 'Supply --fixture <directory created by pg-fixture.sh>');
check(!process.env['DEBUG'] && !process.env['PWDEBUG'], 'Disable debug tracing before running a password smoke');
const fixture = resolve(values.fixture);
const read = (name: string) => readFileSync(join(fixture, name), 'utf8').trim();
check(read('.nyala-pg-fixture') === 'nyala-pg17-fixture-v1', 'Expected a Nyala test cluster');
const dbPort = read('port');
check(/^\d+$/.test(dbPort) && Number(dbPort) !== 5432 && read('cluster/postmaster.pid').split('\n')[3] === dbPort, 'Invalid fixture port');
const port = Number(values.port ?? '9361');
check(Number.isInteger(port) && port > 1024 && port < 65536 && port !== Number(dbPort), 'Invalid CDP port');
const evidenceDir = resolve(values.evidence ?? join(tmpdir(), `nyala-pg-smoke-${Date.now()}`));
mkdirSync(evidenceDir, { mode: 0o700 });
const profile = join(evidenceDir, 'user-data', 'User');
mkdirSync(profile, { recursive: true });
writeFileSync(join(profile, 'settings.json'), JSON.stringify({
	'files.simpleDialog.enable': true,
	'window.dialogStyle': 'custom', 'window.menuStyle': 'custom', 'workbench.secondarySideBar.defaultVisibility': 'hidden'
}));

function password(name: string): string {
	const file = name + '.password';
	const stat = lstatSync(join(fixture, file));
	check(stat.isFile() && !(stat.mode & 0o077), 'Insecure test password file');
	const value = read(file);
	check(/^[a-f0-9]{48}$/.test(value), 'Unexpected test credential format');
	return value;
}

const credentials = { a: password('a'), b: password('b'), invalid: randomBytes(24).toString('hex') };
const steps: { name: string; result: 'PASS' | 'FAIL'; detail?: string }[] = [];

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
	try {
		const result = await fn();
		steps.push({ name, result: 'PASS' });
		console.log(`PASS  ${name}`);
		return result;
	} catch (error) {
		// Playwright exceptions can contain method arguments. Keep only a sanitized first line.
		const message = error instanceof Error ? error.message.split('\n')[0] : 'Unexpected error';
		const detail = message.replace(/[a-f0-9]{48}/gi, '[redacted]');
		steps.push({ name, result: 'FAIL', detail });
		console.error(`FAIL  ${name} (${detail})`);
		throw error;
	}
}

async function login(page: Page, suffix: 'a' | 'b', mode: 'wrong' | 'verified' | 'local'): Promise<ISmokeConnection> {
	const before = await api<ISmokeConnection[]>(page, 'connections');
	await runCommand(page, 'Nyala: Add PostgreSQL Connection');
	const title = (field: string) => page.locator('.quick-input-widget .quick-input-title')
		.filter({ hasText: 'PostgreSQL: ' + field }).waitFor({ state: 'visible', timeout: 10_000 });
	const database = 'nyala_' + suffix;
	const user = 'nyala_reader_' + suffix;
	const input = page.locator(QUICK_INPUT);
	for (const [field, value] of [['Host', '127.0.0.1'], ['Port', dbPort], ['Database', database], ['User', user]]) {
		await title(field);
		await input.fill(value);
		await page.keyboard.press('Enter');
	}
	await title('SSL Mode');
	await pick(page, mode === 'verified' ? 'verify-full' : 'disable');
	await title('Password');
	const secret = page.locator(QUICK_INPUT + '[type="password"]:focus');
	await secret.waitFor({ timeout: 5_000 });
	await secret.fill(mode === 'wrong' ? credentials.invalid : credentials[suffix]);
	await page.keyboard.press('Enter');
	await input.waitFor({ state: 'hidden', timeout: 5_000 });
	const label = `${database} @ 127.0.0.1:${dbPort} (${user})`;
	return until(`PostgreSQL ${mode} login`, async () => (await api<ISmokeConnection[]>(page, 'connections')).find(c =>
		c.displayName === label && c.status === (mode === 'local' ? 'connected' : 'error') &&
		(mode !== 'verified' || !before.some(previous => previous.profileId === c.profileId))));
}

async function expand(page: Page, label: string, open = true): Promise<void> {
	const row = await connectionRow(page, label);
	if (await row.getAttribute('aria-expanded') !== String(open)) {
		await row.locator('.monaco-tl-twistie').click();
	}
}

function checkExecution(result: ISmokeExecution, tab: ISmokeContext, sql: string, error?: RegExp): void {
	check(result.profileId === tab.profileId && result.profileName === tab.connectionName, 'Execution used a different database');
	check(result.sql === sql, 'Statement changed on execution');
	if (error) {
		check(result.state === 'failed' && error.test(result.error ?? ''), 'Expected a specific query denial');
	} else {
		check(result.state === 'completed', 'PostgreSQL query did not complete');
	}
}

async function executeCurrent(page: Page, tab: ISmokeContext, sql: string, error?: RegExp): Promise<void> {
	const previous = await api<ISmokeExecution | undefined>(page, 'execution', [tab.queryId]);
	const result = await executeAndWait(page, tab.queryId, previous?.requestId, `${modifier}+Enter`);
	checkExecution(result, tab, sql, error);
}

async function execute(page: Page, tab: ISmokeContext, sql: string, error?: RegExp): Promise<void> {
	await replaceEditorText(page, sql);
	await executeCurrent(page, tab, sql, error);
}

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

async function exercise(page: Page): Promise<void> {
	const connections = () => api<ISmokeConnection[]>(page, 'connections');
	const contexts = () => api<ISmokeContext[]>(page, 'contexts');
	const bound = (connection: ISmokeConnection) => until('query tab bound to its database', async () =>
		(await contexts()).find(c => c.profileId === connection.profileId && c.canExecute));
	const { a, b } = await step('Reject a wrong SCRAM password and correct the same profile', async () => {
		const failed = await login(page, 'a', 'wrong');
		await expand(page, failed.displayName);
		const row = await connectionRow(page, 'Connection failed');
		check(/authenticat|password/i.test(await row.textContent() ?? ''), 'Expected an authentication error');
		const a = await login(page, 'a', 'local');
		check(a.profileId === failed.profileId && (await connections()).length === 1, 'Retry duplicated the profile');
		return { a, b: await login(page, 'b', 'local') };
	});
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
	await step('Reject a self-signed server with verify-full and keep both local sessions', async () => {
		const tls = await login(page, 'a', 'verified');
		// Both modes have the same display name and different TLS descriptions.
		const target = page.locator(TREE_ROW).filter({ hasText: tls.displayName })
			.filter({ has: page.locator('.label-description').filter({ hasText: 'verify-full' }) });
		await target.locator('.monaco-tl-twistie').click();
		const row = await connectionRow(page, 'Connection failed');
		check(/TLS|certificate|SSL/i.test(await row.textContent() ?? ''), 'Expected a TLS validation error');
		check((await connections()).filter(c => c.status === 'connected').length === 2, 'TLS rejection changed an existing connection');
		const observations = JSON.stringify([await connections(), await contexts(), await api(page, 'executions'), await texts(page, TREE_ROW)]);
		check(!Object.values(credentials).some(value => observations.includes(value)), 'Credential exposed in the tree or test snapshots');
	});
	await step('Close both isolated test tabs without saving', async () => {
		const tabs = page.locator('.part.editor .tab');
		for (const remaining of [1, 0]) {
			const dirty = await page.locator('.part.editor .tab.active.dirty').isVisible();
			await focusEditor(page);
			await page.keyboard.press(`${modifier}+w`);
			if (dirty) {
				await page.locator('.monaco-dialog-box .monaco-button').filter({ hasText: /^Don.t Save$/ }).click({ timeout: 5_000 });
			}
			await until('closed SQL tab', async () => (await tabs.count()) === remaining, 5_000);
		}
	});
}

async function main(): Promise<void> {
	check(!await isPortOpen(port), 'The CDP port is occupied');
	const launcher = launch(values.app ?? '', evidenceDir, port, import.meta.filename);
	let browser: Browser | undefined;
	try {
		const page = await step('Start a hidden workbench with an isolated profile', async () => {
			const connection = await connect(port);
			browser = connection.browser;
			await whenRestored(connection.page);
			return connection.page;
		});
		await exercise(page);
		await step('Quit the isolated app', async () => check(await closeWindow(page, launcher), 'Desktop shutdown timed out'));
	} finally {
		await browser?.close().catch(() => undefined);
		stop(launcher);
		await until('test process exit', async () => launcher.exitCode !== null || launcher.signalCode !== null, 8_000);
	}
}

async function scan(): Promise<void> {
	const needles = Object.values(credentials).flatMap(text => [Buffer.from(text), Buffer.from(text, 'utf16le')]);
	const files = readdirSync(evidenceDir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
	check(files.some(f => f.name === 'renderer.log'), 'Missing renderer logs');
	for (const file of files) {
		const contents = readFileSync(join(file.parentPath, file.name));
		check(!needles.some(n => contents.includes(n)), 'Test credential leaked to the isolated workbench profile or logs');
	}
}

let failed = false;
try {
	await main();
} catch {
	failed = true;
}
try {
	await step('Scan logs and profile files for plaintext fixture credentials', scan);
} catch {
	failed = true;
}
const result = failed ? 'FAIL' : 'PASS';
writeFileSync(join(evidenceDir, 'result.json'), JSON.stringify({
	result, platform: `${process.platform} ${release()} ${process.arch}`, node: process.version, app: values.app ?? 'development',
	commit: spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), steps,
}, null, 2));
console.log(`${result}  ${steps.filter(step => step.result === 'PASS').length}/${steps.length} steps, evidence in ${evidenceDir}`);
process.exitCode = failed ? 1 : 0;
