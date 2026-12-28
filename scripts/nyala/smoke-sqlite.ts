/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Native SQLite workflow smoke. Creates two real SQLite files, drives the actual Workbench to add
// and connect them, binds two query tabs to different databases, executes the current statement,
// a selection and a whole script over the normal commands, and observes the execution service
// through the smoke-only hook. Values are verified in the rendered table,
// without an extra cursor read or a second execution path.
//
// Usage: node --experimental-strip-types scripts/nyala/smoke-sqlite.ts [--app <installation directory>] [--evidence <dir>] [--port <n>] [--show-window] [--transactions] [--history] [--large-grid] [--large-catalog] [--grid-copy] [--running-close] [--assistant] [--catalog-only | --stress | --stress-quick]
// --grid-copy is opt-in on macOS and overwrites the system clipboard.

import { execSync, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, EOL, release, totalmem } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import type { Browser, Page } from 'playwright-core';
import { checkCatalog } from './smoke-catalog.ts';
import { checkQueryWorkbench, expectSteps } from './smoke-workbench.ts';
import { disableHistory, recordHistory, restoreHistory, verifyHistoryOff } from './smoke-history.ts';
import { api, check, checkWorkbench, closeWindow, connect, connectionRow, executeAndWait, expectResult, focusEditor, isPortOpen, launch, modifier, openTreeMenu, packagedSmokeApp, pick, pickTreeAction, QUICK_INPUT, replaceEditorText, ROW_LABEL, runCommand, selectConnection, smokeTempRoot, stop, texts, transactionCommand, TREE, TREE_ROW, until, whenRestored, type ISmokeConnection, type ISmokeContext, type ISmokeExecution } from './smoke-sql.ts';

const root = resolve(import.meta.dirname, '..', '..');
const flag = { type: 'boolean' } as const;
const { values } = parseArgs({
	options: {
		app: { type: 'string' }, port: { type: 'string' }, evidence: { type: 'string' },
		help: flag, 'show-window': flag, transactions: flag, history: flag, 'large-grid': flag, 'large-catalog': flag, 'grid-copy': flag, 'running-close': flag, assistant: flag, 'catalog-only': flag, stress: flag, 'stress-quick': flag
	}
});
if (values.help) {
	console.log('Usage: smoke-sqlite.ts [--app <installation directory>] [--evidence <dir>] [--port <n>] [--show-window] [--transactions] [--history] [--large-grid] [--large-catalog] [--grid-copy] [--running-close] [--assistant] [--catalog-only | --stress | --stress-quick]');
	console.log('Use the Windows directory containing Nyala Studio.exe or the macOS .app. Evidence requires a new or empty directory.');
	console.log('--large-grid and --grid-copy require macOS. --grid-copy overwrites the system clipboard.');
	console.log('--stress runs a separate macOS installed-app benchmark. --stress-quick checks the same paths on a small sample.');
	process.exit(0);
}
check(values.app !== '' && values.evidence !== '', 'Expected nonempty paths');
const evidenceDir = resolve(values.evidence ?? join(smokeTempRoot(), `nyala-sqlite-smoke-${Date.now()}`));
const port = Number(values.port ?? 9334);
check(Number.isInteger(port) && port > 1024 && port < 65536, 'Invalid CDP port');
const app = values.app ?? '';
const installed = app ? packagedSmokeApp(app) : undefined;
const stress = values.stress || values['stress-quick'];
if (values['catalog-only']) {
	check(!Object.entries(values).some(([key, value]) => value === true && !['show-window', 'catalog-only'].includes(key)), 'Run --catalog-only separately from other smoke options');
}
if (stress) {
	check(process.platform === 'darwin' && installed, 'Stress tests require an installed macOS --app');
	check(!(values.stress && values['stress-quick']) && !Object.entries(values).some(([key, value]) =>
		value === true && !['show-window', 'stress', 'stress-quick'].includes(key)), 'Choose either a stress run or the regular regression options');
}
const CONNECTIONS_EMPTY = 'No connections yet. Right-click here to add a database connection.';
const WARNING_MESSAGE = '.notifications-toasts .notification-list-item-message, .monaco-aria-container [role="alert"]';
const OUTPUT_PICKER = '.part.panel > .title .nyala-output-picker';
const RUNTIME_OUTPUT = '.output-view .monaco-editor[data-uri="output:nyalaRuntime"]';
const LONG_READ = 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n) SELECT count(*) FROM n;';

interface IStepResult {
	readonly name: string;
	readonly result: 'PASS' | 'FAIL';
	readonly detail: string;
}

const results: IStepResult[] = [];
let page: Page | undefined;

// A hidden Windows desktop on a hosted runner can stop producing compositor
// frames even when the DOM is responsive. The checks use the DOM and SQL
// results. Keep failure diagnostics bounded when no frame is available.
const hiddenRunner = process.env.GITHUB_ACTIONS === 'true' && !values['show-window'];
async function capture(page: Page, file: string, disableAnimations = false): Promise<void> {
	if (page.isClosed() || (hiddenRunner && file !== 'failure.png')) {
		return;
	}
	await page.screenshot({
		path: join(evidenceDir, 'screenshots', file), scale: 'css',
		animations: disableAnimations ? 'disabled' : 'allow', timeout: 5_000
	}).catch(() => console.warn('No diagnostic screenshot available for ' + file));
}

async function step(name: string, fn: (page: Page) => Promise<string>): Promise<void> {
	check(page, 'workbench page is not connected');
	try {
		const detail = await fn(page);
		results.push({ name, result: 'PASS', detail });
		console.log(`PASS  ${name}: ${detail}`);
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		results.push({ name, result: 'FAIL', detail });
		console.log(`FAIL  ${name}: ${detail}`);
		await capture(page, 'failure.png');
		await page.keyboard.press('Escape').catch(() => undefined);
	}
	const file = `${String(results.length).padStart(2, '0')}-${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.png`;
	await capture(page, file);
	if (results.at(-1)?.result === 'FAIL') {
		throw new Error(`Stopped at ${name}`);
	}
}

async function addConnection(page: Page, path: string): Promise<void> {
	await runCommand(page, 'Nyala: Add SQLite Connection');
	const input = page.locator(QUICK_INPUT);
	await input.waitFor({ state: 'visible', timeout: 10_000 });
	await until('the SQLite open dialog', async () =>
		(await texts(page, '.quick-input-widget .quick-input-title')).some(text => text.includes('SQLite')) ||
		isAbsolute(await input.inputValue({ timeout: 800 })), 12_000);
	await input.fill(path);
	await until('the chosen file suggestion', async () =>
		(await texts(page, ROW_LABEL)).some(text => text === basename(path)), 10_000);
	await page.keyboard.press('Enter');
	await until('the file dialog to close', async () => !(await input.isVisible()), 20_000);
	await until(`connection '${basename(path)}'`, async () => {
		const connections = await api<ISmokeConnection[]>(page, 'connections');
		return connections.find(connection => connection.displayName === basename(path) && connection.status === 'connected');
	}, 30_000);
}

async function expandConnectionTree(page: Page, database: string): Promise<string> {
	const profile = await connectionRow(page, database);
	if (await profile.getAttribute('aria-expanded') !== 'true') {
		await profile.locator('.monaco-tl-twistie').click();
	}
	await until('Tables, Views and Indexes', async () => (await texts(page, `${TREE_ROW} .label-name`)).map(text => text.trim()).includes('Tables'), 20_000);
	const tables = await connectionRow(page, 'Tables');
	if (await tables.getAttribute('aria-expanded') !== 'true') {
		await tables.locator('.monaco-tl-twistie').click();
	}
	await until('the source_marker table', async () => (await texts(page, `${TREE_ROW} .label-name`)).map(text => text.trim()).includes('source_marker'), 20_000);
	const table = await connectionRow(page, 'source_marker');
	if (await table.getAttribute('aria-expanded') !== 'true') {
		await table.locator('.monaco-tl-twistie').click();
	}
	await until('the label column', async () => (await texts(page, `${TREE_ROW} .label-name`)).map(text => text.trim()).includes('label'), 20_000);
	return 'fixture sqlite -> Tables -> source_marker -> label';
}

async function checkQueryTabs(page: Page, expected: string[]): Promise<void> {
	await until('the expected editor tabs', async () => {
		const names = await texts(page, '.part.editor .tabs-container .tab .label-name');
		check(JSON.stringify(names) === JSON.stringify(expected), `expected tabs ${JSON.stringify(expected)}, got ${JSON.stringify(names)}`);
		return true;
	}, 15_000);
}

async function newQuery(page: Page): Promise<string> {
	const before = new Set((await api<ISmokeContext[]>(page, 'contexts')).map(context => context.queryId));
	await runCommand(page, 'Nyala: New Query');
	const context = await until('the new query context', async () => {
		const contexts = await api<ISmokeContext[]>(page, 'contexts');
		return contexts.find(candidate => !before.has(candidate.queryId));
	}, 20_000);
	return context.queryId;
}

async function chooseSqlFile(page: Page, key: string, path: string, suggestion?: string): Promise<void> {
	await page.keyboard.press(`${modifier}+${key}`);
	const input = page.locator(QUICK_INPUT);
	await input.waitFor({ state: 'visible', timeout: 7_000 });
	// The picker first shows a directory. In Save mode an asynchronous listing
	// then inserts the suggested file name, overwriting any earlier keystrokes.
	await until('the file picker default path' + (suggestion ? ' for ' + suggestion : ''), async () => {
		const value = await input.inputValue({ timeout: 1_000 });
		return isAbsolute(value) && (!suggestion || basename(value) === suggestion);
	}, 20_000);
	await input.fill(path);
	// The simple picker switches folders asynchronously. Wait for the target directory
	// before confirming a new file, just as we wait for an existing file to appear.
	const existing = existsSync(path);
	const entry = existing ? basename(path) : 'existing.sql';
	await until('the SQL fixture directory', async () => {
		if (relative(await input.inputValue({ timeout: 1_000 }), path) !== '' || !(await texts(page, ROW_LABEL)).includes(entry)) {
			return false;
		}
		const focused = await texts(page, '.quick-input-widget .quick-input-list .monaco-list-row.focused .label-name');
		return !focused.length || (existing && focused[0] === entry);
	}, 20_000);
	await input.press('Enter');
	if (!existing || key === 'o') {
		await input.waitFor({ state: 'hidden', timeout: 20_000 });
	}
}

async function expectSavedFile(page: Page, path: string, text: string): Promise<void> {
	const name = basename(path);
	await until('file on disk: ' + name, async () => existsSync(path), 20_000);
	await until('exact file contents: ' + name, async () => readFileSync(path, 'utf8') === text, 20_000);
	await until('clean active tab: ' + name, async () =>
		(await texts(page, '.part.editor .tab.active:not(.dirty) .label-name'))[0] === name, 20_000);
}

async function checkResultsPanel(page: Page, database: string, rows: string): Promise<string> {
	const tabs = await texts(page, '.part.panel > .title .composite-bar .action-label:visible');
	const source = await page.locator('.nyala-results-source').innerText();
	const status = await page.locator('.nyala-results-status').innerText();
	const summary = `${source} ${status}`;
	check(tabs.join('|') === 'SQL Results|Output', `panel tabs: ${JSON.stringify(tabs)}, summary: ${summary}`);
	check(source === database && status.startsWith(`· ${rows} · `) && / · \d+ ms$/.test(status), `unexpected result summary: ${summary}`);
	return status.split(' · ').at(-1)!;
}

async function checkActivityBar(page: Page): Promise<void> {
	const bar = page.locator('.part.activitybar');
	const items = bar.locator(':scope > .content > .composite-bar .action-item a.action-label:visible');
	const labels = await items.evaluateAll(icons => icons.map(icon => icon.getAttribute('aria-label') ?? ''));
	const expected = ['Nyala Connections', 'Explorer', 'Extensions'];
	check(labels.length === expected.length && expected.every((name, index) => labels[index].startsWith(name)), `unexpected activity bar: ${JSON.stringify(labels)}`);
	check(await bar.locator('a.action-label[aria-label^="Manage"]').isVisible(), 'expected the Manage gear');
	check(await bar.locator('a.action-label[aria-label^="Accounts"]').isHidden(), 'expected Accounts to be hidden by default');
}

async function reloadWindow(page: Page, confirm?: () => Promise<void>): Promise<void> {
	await page.evaluate(() => { (globalThis as Record<string, unknown>).nyalaSmokeReloadMarker = true; });
	await runCommand(page, 'Developer: Reload Window');
	await confirm?.();
	await until('the window to reload', async () => !(await page.evaluate(() => (globalThis as Record<string, unknown>).nyalaSmokeReloadMarker)), 60_000);
	await whenRestored(page);
}

/** Keep the query file clean so only the running read can veto closing its last tab or reloading. */
async function checkRunningClose(page: Page, database: string): Promise<string> {
	const file = join(evidenceDir, 'fixtures', 'copy.sql');
	const boundTab = () => until('the saved query bound to A', async () =>
		(await api<ISmokeContext[]>(page, 'contexts')).find(c => c.title.startsWith(basename(file)) && c.connectionName === database && c.canExecute), 15_000);
	await page.locator('.part.editor .tab .label-name').filter({ hasText: /^copy\.sql$/ }).click();
	const tab = await boundTab();
	await replaceEditorText(page, LONG_READ);
	await page.keyboard.press(`${modifier}+s`);
	await expectSavedFile(page, file, LONG_READ);
	await focusEditor(page);
	await page.keyboard.press(`${modifier}+Enter`);
	const execution = () => api<ISmokeExecution | undefined>(page, 'execution', [tab.queryId]);
	const pending = await until('the SQLite read to start', async () => {
		const current = await execution();
		return current?.state === 'running' && current.executionId ? current : undefined;
	}, 8_000);

	const dialog = page.locator('.monaco-dialog-box');
	const buttons = dialog.locator('.monaco-button');
	const dismiss = async (action: RegExp, key: 'Escape' | 'Enter') => {
		await buttons.filter({ hasText: action }).waitFor({ timeout: 8_000 });
		await buttons.filter({ hasText: /^Keep Running$/ }).waitFor({ timeout: 5_000 });
		const message = await dialog.innerText();
		check(!message.includes('WITH RECURSIVE') && !message.includes(database) && !message.includes(basename(file)), 'Close prompt exposed query details');
		await page.keyboard.press(key);
		await dialog.waitFor({ state: 'hidden', timeout: 5_000 });
		const current = await execution();
		check(current?.state === 'running' && current.requestId === pending.requestId && current.executionId === pending.executionId, 'Dismissal interrupted or replaced the read');
	};
	await focusEditor(page);
	await page.keyboard.press(`${modifier}+w`);
	await dismiss(/^Stop and Close$/, 'Escape');
	await runCommand(page, 'Developer: Reload Window');
	await dismiss(/^Stop and Reload$/, 'Enter');
	await reloadWindow(page, () => buttons.filter({ hasText: /^Stop and Reload$/ }).click({ timeout: 8_000 }));
	await boundTab();
	check(!(await api<ISmokeExecution[]>(page, 'executions')).length, 'Reload replayed a query');
	return 'Escape kept the tab, Enter kept the same read, explicit reload restored the binding without replay';
}

/** Drive only local preview and review. The assistant must never submit its draft. */
async function checkAssistant(page: Page, database: string): Promise<string> {
	const queryId = await newQuery(page);
	await selectConnection(page, database);
	const contexts = () => api<ISmokeContext[]>(page, 'contexts');
	const known = new Set((await contexts()).map(context => context.queryId));
	const requests = async () => (await api<ISmokeExecution[]>(page, 'executions')).map(record => record.requestId).sort().join();
	const assistant = page.locator('.nyala-assistant:visible');
	const action = (name: string) => assistant.locator(`[data-action="${name}"]`);
	const openPlan = async (sql: string, expected: RegExp) => {
		const previous = await api<ISmokeExecution | undefined>(page, 'execution', [queryId]);
		await replaceEditorText(page, sql);
		const execution = await executeAndWait(page, queryId, previous?.requestId, `${modifier}+Enter`);
		check(execution.sql === sql && execution.profileName === database && execution.state === 'completed', 'SQLite EXPLAIN QUERY PLAN failed');
		await until('the SQLite plan in the results grid', async () => (await texts(page, '.nyala-results-cell')).some(cell => expected.test(cell)), 10_000);
		const before = await requests();
		await page.locator('.part.editor .title .codicon-sparkle:visible').first().click({ timeout: 8_000 });
		await assistant.waitFor({ timeout: 8_000 });
		check(await action('task').inputValue() === 'optimize', 'Expected local plan analysis');
		return before;
	};

	const baseline = await openPlan('EXPLAIN QUERY PLAN SELECT label FROM source_marker WHERE rowid = 1;', /^SEARCH source_marker/);
	await action('preview').click();
	await action('baseline').click({ timeout: 8_000 });
	check(await requests() === baseline, 'Saving the baseline ran SQL');
	await action('source').click();
	await assistant.waitFor({ state: 'hidden', timeout: 8_000 });
	const before = await openPlan('EXPLAIN QUERY PLAN SELECT label FROM source_marker WHERE label = \'withheld_literal\';', /^SCAN source_marker$/);
	await action('tables').click();
	const picker = page.locator('.quick-input-widget');
	await picker.locator('.quick-input-list .monaco-list-row').filter({ hasText: 'source_marker' }).locator('.monaco-checkbox').click({ timeout: 10_000 });
	await picker.locator('.quick-input-action .monaco-button').filter({ hasText: /^OK$/ }).click({ timeout: 5_000 });
	await picker.waitFor({ state: 'hidden', timeout: 5_000 });
	await assistant.locator('.names').filter({ hasText: 'source_marker' }).waitFor({ timeout: 5_000 });

	const draft = action('draft');
	const expected = 'CREATE INDEX "idx_source_marker_label" ON "source_marker" ("label");';
	const preview = async () => {
		await action('preview').click({ timeout: 8_000 });
		await until('the proposed index', async () => await draft.isVisible() && (await draft.inputValue()).trim() === expected, 10_000);
	};
	await preview();
	const evidence = await action('evidence').textContent() ?? '';
	const findings = await action('findings').textContent() ?? '';
	check(/P1.*SCAN/.test(evidence) && /source_marker/.test(evidence) && /label/.test(evidence), 'Expected the selected table and a numbered scan');
	check(/P1/.test(findings) && !/withheld_literal/.test(evidence + findings), 'Missing node reference or a leaked SQL literal');
	check(/Full table scans 0 → 1.*Index accesses 1 → 0/.test(await action('comparison').textContent({ timeout: 5_000 }) ?? ''), 'Expected a scan and index comparison with the pinned plan');
	await action('comparison').scrollIntoViewIfNeeded();
	await capture(page, 'assistant-plan.png');
	await action('discard').click();
	await until('the rejected draft to clear', async () => !await draft.isVisible() || !await draft.inputValue(), 5_000);
	check((await contexts()).length === known.size && await requests() === before, 'Rejecting the recommendation opened an editor or ran SQL');

	await preview();
	const edited = expected.replace('idx_source_marker_label', 'review_marker');
	await draft.fill(edited);
	await action('open-draft').click();
	const opened = await until('a new review tab', async () => (await contexts()).find(context => !known.has(context.queryId)), 10_000);
	check(!opened.profileId && !opened.connectionName && !opened.canExecute, 'Review tab acquired a database binding');
	await until('the edited draft in the SQL editor', async () =>
		(await texts(page, '.part.editor .monaco-editor:visible .view-line')).join('').replaceAll('\u00a0', ' ').includes(edited), 8_000);
	check(await requests() === before, 'Preview or review ran SQL');
	return 'SQLite lookup and scan compared, table selected, literal withheld, draft rejected then edited in an unbound tab, no extra execution';
}

function createFixture(name: string, label: string): string {
	const path = join(evidenceDir, 'fixtures', name);
	const db = new DatabaseSync(path);
	try {
		db.exec('CREATE TABLE source_marker(label TEXT NOT NULL);');
		db.prepare('INSERT INTO source_marker(label) VALUES (?)').run(label);
	} finally {
		db.close();
	}
	return path;
}

/** Exercise the virtual tree, including the page boundary after a catalog refresh. */
async function checkLargeCatalog(page: Page, count = 1001): Promise<string> {
	const table = (index: number) => 'catalog_' + String(index).padStart(String(count).length, '0');
	const path = join(evidenceDir, 'fixtures', 'catalog.sqlite');
	const db = new DatabaseSync(path);
	try {
		db.exec('BEGIN');
		for (let i = 1; i <= count; i++) {
			db.exec(`CREATE TABLE ${table(i)}(value_${i} TEXT)`);
		}
		db.exec(`CREATE VIEW catalog_view AS SELECT * FROM ${table(count)}; CREATE INDEX catalog_index ON ${table(count)}(value_${count}); COMMIT`);
	} finally {
		db.close();
	}

	// Keep group labels unique when the previous fixtures were restored expanded.
	const setExpanded = async (label: string, expanded: boolean) => {
		const row = await connectionRow(page, label);
		if (await row.getAttribute('aria-expanded') !== String(expanded)) {
			await row.locator('.monaco-tl-twistie').click();
		}
	};
	for (const connection of await api<ISmokeConnection[]>(page, 'connections')) {
		await setExpanded(connection.displayName, false);
	}
	await addConnection(page, path);
	await setExpanded(basename(path), true);
	await setExpanded('Views', true);
	await connectionRow(page, 'catalog_view');
	await setExpanded('Indexes', true);
	await connectionRow(page, 'catalog_index');
	await setExpanded('Tables', true);
	await connectionRow(page, table(1));

	const tree = page.locator(TREE);
	const more = tree.locator('.label-name').filter({ hasText: /^Load More/ });
	const tail = tree.getByRole('treeitem', { name: table(count), exact: true });
	const loadTail = async (afterRefresh: boolean) => {
		// End reveals the actual final rows. Absence from an offscreen DOM is not evidence of paging.
		for (let loaded = 1000; loaded < count; loaded += 1000) {
			await tree.press('End');
			await more.waitFor({ timeout: 10_000 });
			const boundary = await connectionRow(page, table(loaded));
			check(await boundary.getAttribute('aria-posinset') === String(loaded) && !await tail.count(), 'unexpected table boundary at ' + loaded);
			await more.click();
			// Refresh keeps the selected table. Restoring it can scroll the first new
			// child out of the virtualized viewport when the last page spans multiple screens.
			if (afterRefresh && loaded + 1000 >= count) {
				await tree.getByRole('treeitem', { name: table(count), exact: true, selected: true }).waitFor({ timeout: 30_000 });
			} else {
				await connectionRow(page, table(loaded + 1));
			}
		}
		await tree.press('End');
		await tail.waitFor({ timeout: 10_000 });
		check(await tail.getAttribute('aria-posinset') === String(count) && await tail.getAttribute('aria-setsize') === String(count) && !await more.count(), 'duplicate or incomplete final page');
		await setExpanded(table(count), true);
		await connectionRow(page, 'value_' + count);
	};
	await loadTail(false);
	await pickTreeAction(page, table(count), 'Refresh');
	await loadTail(true);
	return `Views and Indexes visible, table ${count} expanded before and after Refresh`;
}

/** Opt-in macOS only. Never print, persist or pass the clipboard contents back to the page. */
async function checkGridCopy(page: Page, query: string): Promise<string> {
	const marker = `nyala_copy_63814_${Date.now()}`;
	const big = '9223372036854775807';
	const before = await api<ISmokeExecution>(page, 'execution', [query]);
	await replaceEditorText(page, `SELECT '${marker}' AS same, NULL AS same, 1 AS other UNION ALL SELECT '${marker}_2', ${big}, 2;`);
	const execution = await executeAndWait(page, query, before.requestId, `${modifier}+Enter`);
	check(execution.state === 'completed', 'copy fixture failed to execute');
	await expectResult(page, 'same', marker);
	const cells = page.locator('.nyala-results-cell');
	const selection = page.locator('.nyala-results-cell[aria-selected="true"]');
	const copy = async (count: number, expected: string, key?: string) => {
		check(await selection.count() === count && await selection.first().textContent() === marker, 'unexpected selection before copy');
		if (key) {
			check(await page.locator('.nyala-results-table-container:focus-within').isVisible(), 'grid lost keyboard focus');
			await page.keyboard.press(key);
		} else {
			await page.getByRole('button', { name: 'Copy with Headers', exact: true }).click({ timeout: 5_000 });
		}
		await until(`copy via ${key ?? 'toolbar'} (${count} cells)`, async () => {
			const result = spawnSync('/usr/bin/pbpaste', [], { encoding: 'utf8', timeout: 1_000, maxBuffer: 4096 });
			return result.status === 0 && result.stdout === expected;
		}, 5_000);
	};
	const header = 'same\tsame\n';
	const firstRow = `${marker}\tNULL`;
	const rectangle = `${firstRow}\n${marker}_2\t${big}`;
	await runCommand(page, 'SQL Results: Focus on Results View');
	await until('keyboard focus in results', async () => page.locator('.nyala-results-table-container:focus').isVisible(), 5_000);
	await page.keyboard.press('ArrowRight');
	await copy(1, marker, `${modifier}+c`);
	await page.keyboard.press('Shift+ArrowRight');
	await page.keyboard.press('Shift+ArrowDown');
	await copy(4, rectangle, `${modifier}+c`);
	await copy(4, header + rectangle, `${modifier}+Shift+c`);
	// A different range makes stale clipboard contents fail the toolbar assertion.
	await cells.first().dragTo(cells.nth(1));
	await copy(2, header + firstRow);
	check((await api<ISmokeExecution>(page, 'execution', [query])).requestId === execution.requestId, 'copy re-executed SQL');
	return 'single cell, keyboard rectangle, drag and toolbar, duplicate headers, NULL and exact int64';
}

/** macOS benchmark. Sample just the hidden test app's process group, never the user's instance. */
async function checkLargeGrid(page: Page, launcher: ChildProcess, query: string, width: 20 | 100 | 200, rows = 100_000) {
	const group = launcher.pid;
	check(process.platform === 'darwin' && group, '--large-grid requires a macOS test process group');
	const samples: { rendererKiB: number; runtimeKiB: number; ms: number }[] = [];
	const start = Date.now();
	const sample = () => {
		const { runtimeKiB, rendererKiB } = readMemory(group);
		samples.push({ rendererKiB, runtimeKiB, ms: Date.now() - start });
	};
	const columns = Array.from({ length: width }, (_, index) => (index % 4 === 0 ? '\n  ' : '') + 'x+' + index + ' AS col_' + (index + 1));
	await replaceEditorText(page, 'WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<' + rows + ')\nSELECT' + columns.join(', ') + '\nFROM n;');
	const before = await api<ISmokeExecution>(page, 'execution', [query]);
	sample();
	const timer = setInterval(sample, 250);
	try {
		const pressed = Date.now();
		await page.keyboard.press('Meta+Enter');
		await page.locator('.nyala-results-column').filter({ hasText: /^col_1$/ }).waitFor({ timeout: 15_000 });
		const firstMs = Date.now() - pressed;
		const active = await api<ISmokeExecution>(page, 'execution', [query]);
		const copyButton = page.locator('.nyala-results-toolbar').getByRole('button', { name: 'Copy', exact: true });
		await page.locator('.nyala-results-cell').first().click();
		check(await copyButton.isEnabled(), 'copy should be enabled on a selected cell');
		const metrics = await page.evaluate(async ({ width, rows }) => {
			const grid = document.querySelector<HTMLElement>('.nyala-results-table-container')!;
			let peakRows = 0;
			let peakCells = 0;
			let pages = 0;
			let end = 0;
			let maxCached = 0;
			const started = performance.now();
			const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
			for (; ;) {
				await frame();
				const summary = document.querySelector('.nyala-results-status')?.textContent ?? '';
				if (performance.now() - started > (rows > 100_000 ? 300_000 : 150_000) || document.querySelector('.nyala-results-message')) {
					throw new Error('Grid stopped at ' + end + ': ' + summary);
				}
				const range = /Rows (\d+)\u2013(\d+)/.exec(summary);
				if (!range || Number(range[2]) === end) {
					continue;
				}
				const previous = end;
				end = Number(range[2]);
				pages++;
				// The Workbench requests 500 rows and the Rust cursor caps each page at 20,000 cells.
				if (end !== (previous ? Math.min(rows, previous + Math.min(500, Math.floor(20_000 / width))) : 100)) {
					throw new Error('Unexpected read range ' + summary);
				}
				maxCached = Math.max(maxCached, end - Number(range[1]) + 1);
				peakRows = Math.max(peakRows, grid.querySelectorAll('.nyala-results-row').length);
				peakCells = Math.max(peakCells, grid.querySelectorAll('.nyala-results-cell').length);
				if (previous) {
					const boundary = grid.querySelector('[aria-rowindex="' + (previous + 1) + '"] .nyala-results-cell');
					if (boundary?.textContent !== String(previous)) {
						throw new Error('Viewport lost row ' + previous);
					}
				}
				grid.scrollTop = grid.scrollHeight;
				if (end === rows) {
					grid.scrollLeft = grid.scrollWidth;
					break;
				}
			}
			await frame();
			await frame();
			const last = grid.querySelector('[aria-rowindex="' + (rows + 1) + '"] [aria-colindex="' + (width + 1) + '"]')?.textContent;
			return { pages, maxCached, peakRows, peakCells, last, elapsedMs: Math.round(performance.now() - started) };
		}, { width, rows });
		check(metrics.last === String(rows + width - 1) && metrics.maxCached <= 4000 && metrics.peakRows < 50 && metrics.peakCells < 500, 'grid bounds: ' + JSON.stringify(metrics));
		check(await copyButton.isDisabled(), 'selection survived eviction of the first row');
		const after = await api<ISmokeExecution>(page, 'execution', [query]);
		check(active.requestId !== before.requestId && active.requestId === after.requestId && after.state === 'completed', 'large grid query did not complete');
		sample();
		const runtimeKiB = Math.max(...samples.map(s => s.runtimeKiB));
		const rendererKiB = Math.max(...samples.map(s => s.rendererKiB));
		check(runtimeKiB > 0 && rendererKiB > 0, 'missing RSS samples');
		if (width >= 100) {
			check(metrics.maxCached < 4000, 'wide result did not trigger the byte budget');
		}
		const summary = { width, rows, firstMs, ...metrics, runtimeKiB, rendererKiB };
		const label = width === 20 ? 'large-grid' : width === 100 ? 'wide-grid' : 'wide-grid-200';
		writeFileSync(join(evidenceDir, label + '.json'), JSON.stringify({ summary, samples }, null, 2));
		await capture(page, label + '.png', true);
		return summary;
	} finally {
		clearInterval(timer);
	}
}

function prepareProfile(directory: string): string {
	const user = join(directory, 'user-data', 'User');
	mkdirSync(user, { recursive: true });
	writeFileSync(join(user, 'settings.json'), JSON.stringify({ 'files.simpleDialog.enable': true, 'window.dialogStyle': 'custom', 'window.menuStyle': 'custom', 'workbench.secondarySideBar.defaultVisibility': 'hidden' }));
	return user;
}

/** Count only members of the detached test app's process group. */
function readMemory(group: number) {
	const processes = spawnSync('ps', ['-axo', 'pgid=,pid=,rss=,comm='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
	let rendererKiB = 0;
	let runtimeKiB = 0;
	let runtimePid = 0;
	let members = 0;
	for (const line of processes.stdout?.split('\n') ?? []) {
		const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
		if (!match || Number(match[1]) !== group) {
			continue;
		}
		members++;
		if (match[4].endsWith('Helper (Renderer)')) {
			rendererKiB += Number(match[3]);
		} else if (match[4].endsWith('/nyala-runtime')) {
			runtimePid = Number(match[2]);
			runtimeKiB += Number(match[3]);
		}
	}
	return { rendererKiB, runtimeKiB, runtimePid, members: processes.status === 0 ? members : undefined };
}

/** Check an actual SQLite descriptor in addition to the displayed connection state. */
function hasOpenFixture(pid: number, fixture: string): boolean {
	const files = spawnSync('/usr/sbin/lsof', ['-nP', '-p', String(pid), '-Fpn'], { encoding: 'utf8', timeout: 5_000 });
	check(files.status === 0 && files.stdout.startsWith('p' + pid + '\n'), 'Cannot inspect the test runtime file descriptors');
	return files.stdout.split('\n').includes('n' + fixture);
}

async function cycleConnections(page: Page, group: number, path: string, cycles: number) {
	const database = basename(path);
	const fixture = realpathSync.native(path);
	const started = performance.now();
	await addConnection(page, path);
	const runtime = readMemory(group).runtimePid;
	check(runtime > 0, 'Missing runtime in test process group');
	const state = async (status: string) => (await api<ISmokeConnection[]>(page, 'connections')).some(c => c.displayName === database && c.status === status);
	const releaseMs: number[] = [];
	for (let i = 0; i < cycles; i++) {
		if (i > 0) {
			await pickTreeAction(page, database, 'Connect');
			await until('connected fixture', () => state('connected'));
		}
		check(hasOpenFixture(runtime, fixture), 'No SQLite descriptor for the connected test database');
		const t = performance.now();
		await pickTreeAction(page, database, 'Disconnect');
		await until('closed connection and released SQLite descriptor', async () => await state('disconnected') && !hasOpenFixture(runtime, fixture));
		releaseMs.push(Math.round(performance.now() - t));
	}
	check(readMemory(group).runtimePid === runtime, 'The runtime restarted during connection stress');
	return { cycles, elapsedMs: Math.round(performance.now() - started), releaseMs };
}

async function openQueryTabs(page: Page, path: string, count: number) {
	await addConnection(page, path);
	await expandConnectionTree(page, basename(path));
	const ids = new Set<string>();
	const requests = new Set<string>();
	const started = performance.now();
	let last = '';
	for (let i = 0; i < count; i++) {
		await pickTreeAction(page, 'source_marker', 'Generate SELECT');
		const context = await until('a separate bound query tab', async () =>
			(await api<ISmokeContext[]>(page, 'contexts')).find(tab => !ids.has(tab.queryId) && tab.connectionName === basename(path) && tab.canExecute));
		last = context.queryId;
		ids.add(last);
		await focusEditor(page);
		const execution = await executeAndWait(page, last, undefined, modifier + '+Enter');
		check(execution.state === 'completed' && execution.profileId === context.profileId, 'A tab failed or changed its binding');
		requests.add(execution.requestId);
		await expectResult(page, 'label', 'B');
	}
	const tabs = await api<ISmokeContext[]>(page, 'contexts');
	check(tabs.length === count && requests.size === count && tabs.every(tab => ids.has(tab.queryId) && tab.canExecute), 'Lost tab, execution or connection binding');
	return { query: last, count, elapsedMs: Math.round(performance.now() - started) };
}

async function stressWorkbench(page: Page, launcher: ChildProcess) {
	const group = launcher.pid;
	check(group, 'Missing test process group');
	const quick = values['stress-quick'];
	// Include a full final page in both modes so the first and last rows cannot both be visible.
	const tables = quick ? 3000 : 10_000;
	const cycles = quick ? 3 : 100;
	// Both runs exceed the result lease and grid cache limits.
	const tabs = quick ? 5 : 30;
	await page.locator('.nyala-connections-empty').waitFor({ timeout: 15_000 });
	mkdirSync(join(evidenceDir, 'fixtures'));
	const connections = await cycleConnections(page, group, createFixture('fixture-a.sqlite', 'A'), cycles);
	console.log('Connection cycles verified:', connections.cycles);
	const { query, ...queries } = await openQueryTabs(page, createFixture('fixture-b.sqlite', 'B'), tabs);
	console.log('Concurrent tabs verified:', queries.count);
	const grids = [];
	for (const width of [20, 100, 200] as const) {
		const rows = quick ? 5000 : width === 20 ? 1_000_000 : 100_000;
		const summary = await checkLargeGrid(page, launcher, query, width, rows);
		console.log('Grid verified:', JSON.stringify(summary));
		grids.push(summary);
	}
	// Only the last generated tab was edited. Never save its synthetic query.
	await page.keyboard.press(modifier + '+w');
	await page.locator('.monaco-dialog-box .monaco-button').filter({ hasText: /^Don.t Save$/ }).click({ timeout: 15_000 });
	await until('the edited tab to close', async () => (await api<ISmokeContext[]>(page, 'contexts')).length === tabs - 1);
	await runCommand(page, 'View: Close All Editors');
	await until('the remaining clean tabs to close', async () => !(await api<ISmokeContext[]>(page, 'contexts')).length);
	const started = performance.now();
	await checkLargeCatalog(page, tables);
	const catalog = { tables, elapsedMs: Math.round(performance.now() - started) };
	return { connections, queries, grids, catalog };
}

/** Cold means a new process and fresh profile. The OS page cache is not flushed. */
async function runStress(): Promise<void> {
	check(installed, 'An installed desktop is required');
	mkdirSync(join(evidenceDir, 'screenshots'));
	const launches = values['stress-quick'] ? 2 : 10;
	const startupMs: number[] = [];
	let measurements: Awaited<ReturnType<typeof stressWorkbench>> | undefined;
	for (let i = 1; i <= launches; i++) {
		const last = i === launches;
		check(!await isPortOpen(port), 'Refusing to drive an occupied CDP port');
		const directory = last ? evidenceDir : mkdtempSync(join(smokeTempRoot(), 'nyala-boot-'));
		prepareProfile(directory);
		const t = performance.now();
		const launcher = launch(app, directory, port, import.meta.filename, values['show-window']);
		let browser: Browser | undefined;
		try {
			({ browser, page } = await connect(port));
			checkWorkbench(page.url(), installed.workbench);
			await whenRestored(page);
			const ms = Math.round(performance.now() - t);
			startupMs.push(ms);
			await step('Fresh desktop process ' + i, async () => ms + ' ms to Workbench and Nyala smoke API');
			if (last) {
				await step('SQLite stress', async page => {
					measurements = await stressWorkbench(page, launcher);
					return [measurements.connections.cycles + ' connection cycles', measurements.queries.count + ' tabs', measurements.catalog.tables + ' tables', measurements.grids.length + ' grids'].join(', ');
				});
			}
			check(await closeWindow(page, launcher) && launcher.exitCode === 0 && !launcher.signalCode, 'Expected a clean desktop shutdown');
		} finally {
			await browser?.close().catch(() => undefined);
			stop(launcher);
			const group = launcher.pid;
			if (group) {
				await until('the test app process group to exit', async () => readMemory(group).members === 0, 15_000);
			}
			if (!last) {
				rmSync(directory, { recursive: true, force: true });
			}
		}
	}
	await checkLogs();
	check(measurements && startupMs.length === launches, 'Missing stress measurements');
	const report = {
		commit: installed.commit,
		result: 'PASS',
		mode: values.stress ? 'full' : 'quick',
		platform: process.platform,
		arch: process.arch,
		host: { release: release(), cpu: cpus()[0]?.model, logicalCores: cpus().length, memoryBytes: totalmem(), node: process.version },
		startupMs,
		...measurements
	};
	writeFileSync(join(evidenceDir, 'stress.json'), JSON.stringify(report, null, '\t'));
}

async function main(): Promise<void> {
	mkdirSync(join(evidenceDir, 'screenshots'), { recursive: true });
	if (hiddenRunner) {
		console.log('NOT RUN  Routine screenshots on hidden CI desktops. All query and UI checks are enabled.');
	}
	check(process.platform === 'darwin' || (!values['grid-copy'] && !values['large-grid']), '--grid-copy and --large-grid require macOS');
	if (values['grid-copy']) {
		console.warn('--grid-copy will overwrite the system clipboard.');
	}
	mkdirSync(join(evidenceDir, 'fixtures'), { recursive: true });
	const databaseA = createFixture('fixture-a.sqlite', 'A');
	const databaseB = createFixture('fixture-b.sqlite', 'B');
	const sqlPath = join(evidenceDir, 'fixtures', '\u5ba2\u6237\u67e5\u8be2.sql');
	const savedSql = 'SELECT label FROM source_marker;';
	check(!(await isPortOpen(port)), `port ${port} is already serving CDP; refusing to drive another application`);

	const user = prepareProfile(evidenceDir);
	const launcher = launch(app, evidenceDir, port, import.meta.filename, values['show-window']);
	let browser: Browser | undefined;
	let closed = false;
	try {
		({ browser, page } = await connect(port));
		if (installed) {
			checkWorkbench(page.url(), installed.workbench);
		}
		await whenRestored(page);
		if (values['catalog-only']) {
			const tab = await checkCatalog(databaseA, addConnection, step);
			await checkQueryWorkbench(tab, step);
		} else {
			await runRegular(page);
		}
	} finally {
		closed = page && results.at(-1)?.result === 'PASS' ? await closeWindow(page, launcher) : false;
		console.log(`window ${closed ? 'closed' : 'did not close; stopping the launcher'}`);
		await browser?.close().catch(() => undefined);
		stop(launcher);
	}

	check(closed && launcher.exitCode === 0 && launcher.signalCode === null, 'Expected a clean desktop shutdown');
	await checkLogs();

	async function runRegular(page: Page): Promise<void> {
		await step('Light 2026 on a fresh profile', async page => {
			const workbench = page.locator('.monaco-workbench').first();
			const theme = await until('the Light 2026 theme', async () => {
				const classes = await workbench.getAttribute('class');
				return classes?.split(' ').find(value => value.includes('themes-2026-light-json'));
			}, 10_000);
			return theme;
		});

		await step('Database first, then Explorer and Extensions', async page => {
			await checkActivityBar(page);
			await page.locator('.nyala-connections-empty').waitFor({ state: 'visible', timeout: 5_000 });
			return 'three entries, Connections open, Manage visible, Accounts hidden';
		});

		await step('A2 empty Connections state', async page => {
			const activity = page.locator('.part.activitybar .action-item a.action-label[aria-label^="Nyala Connections"]');
			if (await activity.getAttribute('aria-selected') !== 'true' && !await page.locator('.nyala-connections-empty').isVisible() && !await page.locator(TREE).isVisible()) {
				await activity.click();
			}
			const empty = await until('the Connections empty state', async () => {
				const values = await texts(page, '.nyala-connections-empty');
				return values.length ? values : undefined;
			});
			check(empty.length === 1 && empty[0] === CONNECTIONS_EMPTY, `empty states: ${JSON.stringify(empty)}`);
			check(await page.locator('.part.activitybar a.action-label[aria-label^="Nyala Connections"]').count() === 1, 'expected one Connections activity entry');
			check(await page.locator(TREE).count() === 1, 'expected one Connections tree');
			return `empty prompt plus one Connections entry and one tree`;
		});

		await step('Empty area offers Add SQLite Connection', async page => {
			const actions = await openTreeMenu(page, '');
			const labels = await actions.allTextContents();
			check(labels.includes('Add SQLite Connection...'), JSON.stringify(labels));
			await page.keyboard.press('Escape');
			return labels.join(', ');
		});

		await step('A2 add and expand two SQLite databases', async page => {
			await addConnection(page, databaseA);
			await addConnection(page, databaseB);
			const connections = await api<ISmokeConnection[]>(page, 'connections');
			check(connections.length === 2, `connections: ${JSON.stringify(connections)}`);
			check(connections.every(connection => connection.status === 'connected'), `statuses: ${connections.map(connection => connection.status).join(', ')}`);
			const tree = await expandConnectionTree(page, basename(databaseA));
			check((await api<ISmokeConnection[]>(page, 'connections')).every(connection => connection.tables.includes('source_marker')), 'both catalogs should contain source_marker');
			return `${connections.map(connection => connection.displayName).join(', ')}; ${tree}`;
		});

		await step('Database context menu targets the clicked connection', async page => {
			const actions = await openTreeMenu(page, basename(databaseA));
			const labels = await actions.allTextContents();
			check(['New Query', 'Refresh', 'Disconnect', 'Copy Path'].every(label => labels.includes(label)), JSON.stringify(labels));
			await capture(page, 'connection-menu.png', true);
			await page.keyboard.press('Escape');
			return labels.join(', ');
		});

		const script = ['SELECT label FROM source_marker;', 'SELECT 42 AS answer;'].join(EOL);
		let queryA = '';
		let requestA: string | undefined;
		await step('A3 bind query A and execute the statement under the cursor', async page => {
			queryA = await newQuery(page);
			await checkQueryTabs(page, ['Query 1']);
			await selectConnection(page, basename(databaseA));
			await replaceEditorText(page, script);
			await page.keyboard.press('ArrowUp');
			const execution = await executeAndWait(page, queryA, undefined, `${modifier}+Enter`);
			requestA = execution.requestId;
			check(execution.sql === 'SELECT label FROM source_marker;', `sql: ${execution.sql}`);
			check(execution.mode === 'statement', `mode: ${execution.mode}`);
			check(execution.profileName === basename(databaseA), `profile: ${execution.profileName}`);
			await expectResult(page, 'label', 'A');
			await checkResultsPanel(page, basename(databaseA), '1 row');
			const contexts = await api<ISmokeContext[]>(page, 'contexts');
			check(contexts.some(context => context.queryId === queryA && context.connectionName === basename(databaseA) && context.canExecute), `contexts: ${JSON.stringify(contexts)}`);
			return `${execution.mode} '${execution.sql}' -> A from ${execution.profileName}`;
		});

		await step('A3 execute a selection', async page => {
			const line = page.locator('.part.editor .monaco-editor.focused .view-line').nth(1);
			await line.click();
			await page.keyboard.press(process.platform === 'darwin' ? 'Meta+ArrowLeft' : 'Home');
			await page.keyboard.press(process.platform === 'darwin' ? 'Shift+Meta+ArrowRight' : 'Shift+End');
			const execution = await executeAndWait(page, queryA, requestA, `${modifier}+Enter`);
			requestA = execution.requestId;
			check(execution.sql === 'SELECT 42 AS answer;', `sql: ${execution.sql}`);
			check(execution.mode === 'selection', `mode: ${execution.mode}`);
			await expectResult(page, 'answer', '42');
			return `selection '${execution.sql}' -> 42`;
		});

		await step('A3 execute selected SQL, then the full script in order', async page => {
			const verify = async (count: number) => {
				await expectSteps(page, Array<string>(count).fill('completed'));
				const execution = await api<ISmokeExecution>(page, 'execution', [queryA]);
				check(execution.requestId !== requestA && execution.profileName === basename(databaseA), 'Wrong request or connection');
				check(execution.mode === 'statement' && /^SELECT 42 AS answer;?$/.test(execution.sql.trim()), 'Expected one statement per request');
				check(execution.resultIds.length === 1, 'Expected one result from the final statement');
				requestA = execution.requestId;
				await expectResult(page, 'answer', '42');
			};
			await runCommand(page, 'Nyala: Execute Selected Script');
			await verify(1);
			// The shortcut requires editorTextFocus. Don't race focus restoration from the command palette.
			await page.locator(QUICK_INPUT).waitFor({ state: 'hidden', timeout: 5_000 });
			await focusEditor(page);
			await page.locator('.part.editor .monaco-editor.focused:focus-within').waitFor({ timeout: 5_000 });
			await page.keyboard.press(modifier + '+Shift+Enter');
			await verify(2);
			const results = page.locator('.nyala-script-steps [data-status]');
			await results.first().click();
			await expectResult(page, 'label', 'A');
			await results.last().click();
			await expectResult(page, 'answer', '42');
			check((await api<ISmokeExecution>(page, 'execution', [queryA])).requestId === requestA, 'Switching results executed SQL');
			return 'selection returned 42, full script returned A and 42 in separate tabs';
		});

		if (values.transactions) {
			await step('N-402 SQLite reads share their owner until explicit commit or rollback', async page => {
				const tab = (await api<ISmokeContext[]>(page, 'contexts')).find(c => c.queryId === queryA);
				check(tab, 'Expected the original SQLite tab');
				const first = await transactionCommand(page, tab, 'Begin');
				for (const value of [31, 32]) {
					await replaceEditorText(page, `SELECT ${value} AS answer;`);
					const record = await executeAndWait(page, queryA, requestA, `${modifier}+Enter`);
					requestA = record.requestId;
					check(record.state === 'completed', 'Read transaction failed');
					await expectResult(page, 'answer', String(value));
				}
				await transactionCommand(page, tab, 'Commit');
				const next = await transactionCommand(page, tab, 'Begin');
				check(next.transactionId !== first.transactionId, 'SQLite transaction id was reused');
				await transactionCommand(page, tab, 'Rollback');
				return 'two reads, one commit and an independent rollback';
			});
		}

		if (values.history) {
			await step('N-403 opt-in, search redacted SQL, favorite and delete', page => recordHistory(page, queryA));
		}

		await step('A3 refuse blank, comment-only and multi-statement selections without executing', async page => {
			const before = await api<ISmokeExecution | undefined>(page, 'execution', [queryA]);
			const expectWarning = async (sql: string, pattern: RegExp) => {
				await replaceEditorText(page, sql);
				await page.keyboard.press(`${modifier}+A`);
				await page.locator('.part.editor .title .codicon-play').first().click({ timeout: 4_000 });
				const toast = await until(`a warning matching ${pattern}`, async () =>
					(await texts(page, WARNING_MESSAGE)).find(message => pattern.test(message)), 8_000);
				const after = await api<ISmokeExecution | undefined>(page, 'execution', [queryA]);
				check(after?.requestId === before?.requestId, 'an invalid selection was sent to the runtime');
				return toast;
			};
			const blank = await expectWarning('   ', /selection contains no SQL\./i);
			const comment = await expectWarning('-- no statement', /no SQL statement/i);
			const multiple = await expectWarning('SELECT 2; SELECT 3;', /more than one statement/i);
			return `blank: '${blank}'; comment: '${comment}'; multiple: '${multiple}'`;
		});

		let queryB = '';
		await step('A3 second query binds B and leaves query A bound to A', async page => {
			await pickTreeAction(page, basename(databaseB), 'New Query');
			queryB = await until('the new query bound to B', async () => (await api<ISmokeContext[]>(page, 'contexts'))
				.find(context => context.queryId !== queryA && context.connectionName === basename(databaseB) && context.canExecute)?.queryId);
			await checkQueryTabs(page, ['Query 1', 'Query 2']);
			await replaceEditorText(page, 'SELECT label FROM source_marker;');
			await page.keyboard.press('ArrowUp');
			const execution = await executeAndWait(page, queryB, undefined, `${modifier}+Enter`);
			check(execution.profileName === basename(databaseB), `profile: ${execution.profileName}`);
			await expectResult(page, 'label', 'B');
			const contexts = await api<ISmokeContext[]>(page, 'contexts');
			const contextA = contexts.find(context => context.queryId === queryA);
			const contextB = contexts.find(context => context.queryId === queryB);
			check(contextA?.connectionName === basename(databaseA), `query A: ${JSON.stringify(contextA)}`);
			check(contextB?.connectionName === basename(databaseB), `query B: ${JSON.stringify(contextB)}`);
			return `query A remains ${contextA.connectionName}; query B -> B`;
		});

		await step('B2 fetch the next page without executing again', async page => {
			await replaceEditorText(page, 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<105) SELECT x FROM n;');
			const before = await api<ISmokeExecution>(page, 'execution', [queryB]);
			const execution = await executeAndWait(page, queryB, before.requestId, `${modifier}+Enter`);
			await expectResult(page, 'x', '1');
			const duration = await checkResultsPanel(page, basename(databaseB), 'Rows 1\u2013100');
			await page.getByRole('button', { name: 'Next Page', exact: true }).click({ timeout: 8_000 });
			await until('last row in the continuous result', async () => (await texts(page, '.nyala-results-cell')).at(-1) === '105', 8_000);
			check(await checkResultsPanel(page, basename(databaseB), '105 rows') === duration, 'paging changed the execution duration');
			const grid = page.locator('.nyala-results-table-container');
			await grid.evaluate(element => { element.scrollTop = 0; });
			await expectResult(page, 'x', '1');
			check((await texts(page, '.nyala-results-cell')).length < 50, 'the grid rendered the full result');
			check((await api<ISmokeExecution>(page, 'execution', [queryB])).requestId === execution.requestId, 'paging re-executed the query');
			return '100 rows followed by 5 more, then back to row 1 on the same execution';
		});

		await step('N-107 scroll on demand then stop reading the same cursor', async page => {
			await replaceEditorText(page, 'WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n) SELECT x FROM n;');
			const before = await api<ISmokeExecution>(page, 'execution', [queryB]);
			const execution = await executeAndWait(page, queryB, before.requestId, `${modifier}+Enter`);
			await expectResult(page, 'x', '1');
			await page.locator('.nyala-results-table-container').evaluate(element => { element.scrollTop = element.scrollHeight; });
			await page.locator('.nyala-results-status').filter({ hasText: 'Rows 1\u2013600' }).waitFor({ timeout: 10_000 });
			await page.getByRole('button', { name: 'Stop Reading', exact: true }).click({ timeout: 5_000 });
			await page.locator('.nyala-results-status').filter({ hasText: 'Reading stopped' }).waitFor({ timeout: 5_000 });
			check((await texts(page, '.nyala-results-cell')).includes('100'), 'stop discarded the previous viewport');
			check((await api<ISmokeExecution>(page, 'execution', [queryB])).requestId === execution.requestId, 'scroll re-executed SQL');
			return 'unbounded source, 600 rows fetched on demand, retained the previous viewport';
		});

		if (values['large-grid']) {
			await step('N-205 stream 100000 rows by 20 columns through the virtual grid', async page => JSON.stringify(await checkLargeGrid(page, launcher, queryB, 20)));
			await step('N-205 enforce byte limits across 100000 rows by 100 columns', async page => JSON.stringify(await checkLargeGrid(page, launcher, queryB, 100)));
		}

		if (values['grid-copy']) {
			await step('N-205 copy a cell and TSV rectangles with optional headers', page => checkGridCopy(page, queryB));
		}

		await step('B3 cancel a running query and run again', async page => {
			await replaceEditorText(page, LONG_READ);
			await page.keyboard.press(`${modifier}+Enter`);
			await page.getByRole('button', { name: 'Cancel Query', exact: true }).click({ timeout: 8_000 });
			const stopped = await until('cancellation to settle', async () => {
				const record = await api<ISmokeExecution>(page, 'execution', [queryB]);
				return record.state === 'cancelled' ? record : undefined;
			}, 10_000);
			await replaceEditorText(page, 'SELECT 1 AS n, NULL AS missing, 9223372036854775807 AS big;');
			await executeAndWait(page, queryB, stopped.requestId, `${modifier}+Enter`);
			await expectResult(page, 'n', '1');
			check((await texts(page, '.nyala-results-cell')).join(',') === '1,NULL,9223372036854775807', 'typed rows after cancellation');
			return 'cancelled and reran with NULL and lossless int64';
		});

		await step('Table menu generates SELECT for A without running SQL', async page => {
			await pickTreeAction(page, 'source_marker', 'Generate SELECT');
			const context = await until('the new tab bound to A', async () => (await api<ISmokeContext[]>(page, 'contexts'))
				.find(candidate => candidate.queryId !== queryA && candidate.queryId !== queryB && candidate.connectionName === basename(databaseA) && candidate.canExecute));
			check(!(await api<ISmokeExecution | undefined>(page, 'execution', [context.queryId])), 'Generate SELECT executed a statement');
			await checkQueryTabs(page, ['Query 1', 'Query 2', 'source_marker']);
			await focusEditor(page);
			const result = await executeAndWait(page, context.queryId, undefined, `${modifier}+Enter`);
			check(result.sql === 'SELECT * FROM "source_marker";', `sql: ${result.sql}`);
			await expectResult(page, 'label', 'A');
			return 'SQL ran only on explicit execution and returned A';
		});

		await step('Repeated Generate SELECT names each tab without consuming a query number', async page => {
			await pickTreeAction(page, 'source_marker', 'Generate SELECT');
			await page.locator('.part.editor .tab.active .label-name').filter({ hasText: /^source_marker \(2\)$/ }).waitFor({ timeout: 5_000 });
			await newQuery(page);
			await checkQueryTabs(page, ['Query 1', 'Query 2', 'source_marker', 'source_marker (2)', 'Query 3']);
			return 'two table tabs and three numbered queries';
		});

		await step('N-206 cancel Save and decline overwrite without losing edits or the binding', async page => {
			await page.locator('.part.editor .tab .label-name').filter({ hasText: /^Query 2$/ }).click();
			await replaceEditorText(page, 'SELECT 42;');
			await page.keyboard.press(`${modifier}+s`);
			const input = page.locator(QUICK_INPUT);
			await until('suggested SQL filename', async () => (await input.inputValue({ timeout: 800 })).endsWith('Query 2.sql'), 6_000);
			await page.keyboard.press('Escape');
			const existing = join(evidenceDir, 'fixtures', 'existing.sql');
			writeFileSync(existing, 'SELECT 0;');
			await chooseSqlFile(page, 's', existing, 'Query 2.sql');
			const overwrite = page.locator('.quick-input-title').filter({ hasText: 'overwrite' });
			await overwrite.waitFor({ timeout: 6_000 });
			await page.keyboard.press('Escape');
			await overwrite.waitFor({ state: 'hidden', timeout: 5_000 });
			await page.keyboard.press('Escape');
			check(readFileSync(existing, 'utf8') === 'SELECT 0;', 'the declined file was modified');
			check((await texts(page, '.part.editor .tab.active.dirty .label-name'))[0] === 'Query 2', 'lost unsaved query after cancellation');
			check((await api<ISmokeContext[]>(page, 'contexts')).some(c => c.queryId === queryB && c.connectionName === basename(databaseB)), 'lost binding B');
			return 'file untouched, Query 2 dirty and bound to B';
		});

		await step('N-206 save a Chinese filename and update the same file', async page => {
			await chooseSqlFile(page, 's', sqlPath, 'Query 2.sql');
			await expectSavedFile(page, sqlPath, 'SELECT 42;');
			await replaceEditorText(page, savedSql);
			await page.keyboard.press(`${modifier}+s`);
			await expectSavedFile(page, sqlPath, savedSql);
			const contexts = await api<ISmokeContext[]>(page, 'contexts');
			check(contexts.find(c => c.queryId === queryA)?.connectionName === basename(databaseA), 'changed binding A');
			check(contexts.find(c => c.queryId === queryB)?.connectionName === basename(databaseB), 'changed binding B');
			return 'same file updated, bindings A and B unchanged';
		});

		await step('N-206 save a generated SELECT and use Save As on a separate query', async page => {
			const generated = join(evidenceDir, 'fixtures', 'source_marker.sql');
			await page.locator('.part.editor .tab .label-name').filter({ hasText: /^source_marker$/ }).click();
			await page.locator('.part.editor .tab.active .label-name').filter({ hasText: /^source_marker$/ }).waitFor();
			await focusEditor(page);
			await chooseSqlFile(page, 's', generated, 'source_marker.sql');
			await expectSavedFile(page, generated, 'SELECT * FROM "source_marker";');
			await page.locator('.part.editor .tab .label-name').filter({ hasText: /^Query 1$/ }).click();
			const multiline = ['SELECT \'\u4e2d\u6587\';', 'SELECT 1;'].join(EOL);
			await replaceEditorText(page, multiline);
			const copy = join(evidenceDir, 'fixtures', 'copy.sql');
			await chooseSqlFile(page, 'Shift+s', copy, 'Query 1.sql');
			await expectSavedFile(page, copy, multiline);
			return 'table query saved without editing, multiline SQL copied verbatim';
		});

		await step('Disconnect only the right-clicked database', async page => {
			await pickTreeAction(page, basename(databaseA), 'Disconnect');
			await until('A disconnected and B connected', async () => {
				const connections = await api<ISmokeConnection[]>(page, 'connections');
				return connections.some(item => item.displayName === basename(databaseA) && item.status === 'disconnected') &&
					connections.some(item => item.displayName === basename(databaseB) && item.status === 'connected');
			});
			return 'A disconnected, B connected';
		});

		await step('N-201 Reconnect A to its expanded table and select a column', async page => {
			await pickTreeAction(page, basename(databaseA), 'Connect');
			await connectionRow(page, 'label');
			await selectConnection(page, basename(databaseA));
			await (await connectionRow(page, 'label')).locator('.label-name').click();
			return 'source_marker expanded without clicking any twisties, label selected';
		});

		await step('Output defaults to Nyala Runtime and keeps all logs accessible', async page => {
			const tabs = page.locator('.part.panel > .title .composite-bar .action-label:visible');
			await tabs.filter({ hasText: /^Output$/ }).click({ timeout: 5_000 });
			const selector = page.locator(OUTPUT_PICKER);
			const entries = '.action-widget .monaco-list-row:visible';
			const openMenu = async (active: string) => {
				await selector.filter({ hasText: active }).click({ timeout: 5_000 });
				await page.locator(entries).first().waitFor({ timeout: 5_000 });
				const labels = await texts(page, entries);
				check(labels.join('|') === 'Nyala Runtime|Show All Logs...', `output menu: ${JSON.stringify(labels)}`);
			};
			const openLogs = async () => {
				await openMenu('Nyala Runtime');
				await page.locator(entries).last().click();
				await until('the full output channel list', async () => {
					const labels = await texts(page, ROW_LABEL);
					return ['Nyala Runtime', 'Tasks', 'Window'].every(label => labels.includes(label));
				}, 5_000);
			};
			await page.locator(RUNTIME_OUTPUT).waitFor({ timeout: 5_000 });
			await openMenu('Nyala Runtime');
			await capture(page, 'output-menu.png', true);
			await page.keyboard.press('Escape');
			await openLogs();
			await page.keyboard.press('Escape');
			await openLogs();
			await pick(page, 'Window');
			await page.locator('.output-view .monaco-editor[data-uri="output:rendererLog"]').waitFor({ timeout: 5_000 });
			await openMenu('Window');
			await page.locator(entries).first().click();
			await page.locator(RUNTIME_OUTPUT).waitFor({ timeout: 5_000 });
			await openLogs();
			await pick(page, 'Window');
			await selector.filter({ hasText: 'Window' }).waitFor({ timeout: 5_000 });
			return 'two shortcuts, cancel, reopen, Window, back to Nyala Runtime, leave Window active for reload';
		});

		const editorLines = page.locator('.part.editor .monaco-editor:visible .view-line');
		const visibleSql = async () => (await editorLines.allTextContents()).join('\n').replaceAll('\u00a0', ' ');
		const restoredTabs = ['copy.sql', basename(sqlPath), 'source_marker.sql', 'Query 1', 'Query 2'];
		await step('N-206 restore SQL tabs and their own connections without executing', async page => {
			await reloadWindow(page);
			await checkQueryTabs(page, restoredTabs);
			const contexts = await until('A and B query bindings after reload', async () => {
				const tabs = await api<ISmokeContext[]>(page, 'contexts');
				return tabs.some(c => c.title.startsWith('copy.sql') && c.connectionName === basename(databaseA) && c.canExecute) &&
					tabs.some(c => c.title.startsWith(basename(sqlPath)) && c.connectionName === basename(databaseB) && c.canExecute) ? tabs : undefined;
			}, 15_000);
			check(contexts.filter(c => c.profileId || c.canExecute).length === 2, 'unexpected binding on a tab unbound before reload');
			check(!(await api<ISmokeExecution[]>(page, 'executions')).length, 'restoring a file ran a query');
			await page.locator('.part.editor .tab .label-name').filter({ hasText: basename(sqlPath) }).click();
			await until('restored SQL text', async () => await visibleSql() === savedSql, 10_000);
			check(!await page.locator('.part.editor .tab.active.dirty').isVisible(), 'a restored file was dirty');
			await capture(page, 'restored-files.png', true);
			return 'three saved files and two untitled tabs, SQL restored before Open File';
		});

		await step('N-201 A2 Reload restores active connections, tree and column selection', async page => {
			await checkActivityBar(page);
			const activity = page.locator('.part.activitybar .action-item a.action-label[aria-label^="Nyala Connections"]');
			if (await activity.getAttribute('aria-selected') !== 'true' && !await page.locator('.nyala-connections-empty').isVisible() && !await page.locator(TREE).isVisible()) {
				await activity.click();
			}
			const profile = await connectionRow(page, basename(databaseA));
			check(await profile.getAttribute('aria-expanded') === 'true', 'profile expansion was lost on reload');
			const connections = await api<ISmokeConnection[]>(page, 'connections');
			check(connections.length === 2 && connections.every(item => item.status === 'connected' && item.tables.includes('source_marker')), 'missing reconnected catalog');
			await until('previously selected column', async () =>
				(await texts(page, `${TREE_ROW}.selected .label-name`)).some(name => name.trim() === 'label'), 10_000);
			await capture(page, 'tree-restored.png', true);
			return 'both profiles reconnected, A restored through the selected column';
		});

		await step('Reload defaults to Nyala Runtime after viewing Window', async page => {
			await page.locator(OUTPUT_PICKER).filter({ hasText: 'Nyala Runtime' }).waitFor({ timeout: 5_000 });
			await page.locator(RUNTIME_OUTPUT).waitFor({ timeout: 5_000 });
			return 'the Output label and editor both point to the runtime log';
		});

		if (values.history) {
			await step('N-403 reload without replay, downgrade privacy and clear history', restoreHistory);
		}

		await step('N-206 restore B, execute on B and switch to A', async page => {
			await chooseSqlFile(page, 'o', sqlPath);
			await checkQueryTabs(page, restoredTabs);
			const reopened = await until('the saved local query to open', async () =>
				(await api<ISmokeContext[]>(page, 'contexts')).find(c => c.title.startsWith(basename(sqlPath))), 10_000);
			check(reopened.canExecute && reopened.connectionName === basename(databaseB) && reopened.queryId !== queryB, 'missing restored binding to B');
			check((await api<ISmokeExecution[]>(page, 'executions')).length === 0, 'opening SQL ran a query');
			await focusEditor(page);
			const restored = await executeAndWait(page, reopened.queryId, undefined, `${modifier}+Enter`);
			check(restored.profileName === basename(databaseB), 'restored query used the wrong database');
			await expectResult(page, 'label', 'B');
			await selectConnection(page, basename(databaseA));
			await focusEditor(page);
			const result = await executeAndWait(page, reopened.queryId, restored.requestId, `${modifier}+Enter`);
			check(result.sql === savedSql && result.profileName === basename(databaseA), 'wrong reopened SQL or database');
			await expectResult(page, 'label', 'A');
			await capture(page, 'save-query.png', true);
			return 'restored file returned B, manual switch returned A';
		});

		if (values.history) {
			await step('N-403 verify metadata and disable history', disableHistory);
		}

		await step('N-206 cancel closing an edited SQL file, then save on close', async page => {
			const edit = 'SELECT 77;';
			await replaceEditorText(page, edit);
			const save = page.locator('.monaco-dialog-box .monaco-button').filter({ hasText: /^Save$/ });
			await page.keyboard.press(`${modifier}+w`);
			await save.waitFor({ timeout: 15_000 });
			await page.keyboard.press('Escape');
			await save.waitFor({ state: 'hidden', timeout: 15_000 });
			check(readFileSync(sqlPath, 'utf8') === savedSql, 'cancelled close changed the file');
			check((await texts(page, '.part.editor .tab.active.dirty .label-name'))[0] === basename(sqlPath), 'cancelled close lost the dirty editor');
			await page.keyboard.press(`${modifier}+w`);
			await save.click({ timeout: 15_000 });
			await until('saved file and closed tab', async () => readFileSync(sqlPath, 'utf8') === edit &&
				!(await texts(page, '.part.editor .tab .label-name')).includes(basename(sqlPath)), 15_000);
			return 'Cancel kept the tab dirty and the file intact, Save wrote and closed it';
		});

		const draftFiles = () => readdirSync(user, { recursive: true, encoding: 'utf8' })
			.filter(path => path.includes('nyala-query-drafts') && path.endsWith('.json')).map(path => join(user, path));
		const draftText = 'SELECT \'\u8349\u7a3f\' AS note;';
		await step('N-206 restore a draft on A, keep B disconnected and run no SQL', async page => {
			await pickTreeAction(page, basename(databaseB), 'Disconnect');
			await until('explicit disconnect of B', async () => (await api<ISmokeConnection[]>(page, 'connections')).some(c => c.displayName === basename(databaseB) && c.status === 'disconnected'));
			const queryId = await newQuery(page);
			await selectConnection(page, basename(databaseA));
			await replaceEditorText(page, 'SELECT 123;');
			check(!draftFiles().length, 'drafts were enabled on a fresh profile');
			const settings = join(user, 'settings.json');
			writeFileSync(settings, JSON.stringify({ ...JSON.parse(readFileSync(settings, 'utf8')), 'nyala.query.restoreDrafts': true }));
			await until('a local draft for the existing editor', async () => draftFiles().some(path =>
				basename(path) === queryId + '.json' && JSON.parse(readFileSync(path, 'utf8')).text === 'SELECT 123;'), 12_000);
			await replaceEditorText(page, draftText);
			await reloadWindow(page);
			await until('restored draft text', async () => await visibleSql() === draftText, 10_000);
			await until('restored draft binding to A', async () => (await api<ISmokeContext[]>(page, 'contexts')).some(c =>
				c.queryId === queryId && c.canExecute && c.connectionName === basename(databaseA)), 15_000);
			check((await api<ISmokeConnection[]>(page, 'connections')).some(c => c.displayName === basename(databaseB) && c.status === 'disconnected'), 'reconnected B after explicit disconnect');
			check(!(await api<ISmokeExecution[]>(page, 'executions')).length, 'draft restoration executed SQL');
			check(await page.locator('.part.editor .tab.active.dirty').isVisible(), 'recovered text must remain unsaved');
			await capture(page, 'draft-restored.png', true);
			return 'latest draft restored dirty on A, B stayed offline, zero executions';
		});

		await step('N-206 clear drafts without changing the editor or saved files', async page => {
			await runCommand(page, 'Nyala: Clear Local SQL Drafts');
			const buttons = page.locator('.monaco-dialog-box .monaco-button');
			await buttons.filter({ hasText: /^Clear Drafts$/ }).click({ timeout: 5_000 });
			await until('the draft files to be cleared', async () => !draftFiles().length, 5_000);
			check(await visibleSql() === draftText && readFileSync(sqlPath, 'utf8') === 'SELECT 77;', 'clear changed the buffer or a saved file');
			await focusEditor(page);
			await page.keyboard.press(`${modifier}+w`);
			await buttons.filter({ hasText: /^Don.t Save$/ }).click({ timeout: 15_000 });
			// The draft was restored to the left of both untitled tabs, taking the first number.
			await checkQueryTabs(page, ['copy.sql', 'source_marker.sql', 'Query 2', 'Query 3']);
			await reloadWindow(page);
			await checkQueryTabs(page, restoredTabs.filter(name => name !== basename(sqlPath)));
			check(!draftFiles().length && !(await visibleSql()).includes('\u8349\u7a3f'), 'cleared draft returned');
			return 'the editor kept its text, saved SQL was untouched and the discarded draft stayed gone';
		});

		if (values.history) {
			await step('N-403 history stays off after reload', verifyHistoryOff);
		}

		if (values['running-close']) {
			await step('P4.2 confirm closing a running query and reloading the window', page => checkRunningClose(page, basename(databaseA)));
		}

		if (values.assistant) {
			await step('P5 analyze a local SQLite plan and review a draft without executing', page => checkAssistant(page, basename(databaseA)));
		}

		if (values['large-catalog']) {
			await step('N-201 page and refresh a large SQLite catalog', checkLargeCatalog);
		}
	}
}

async function checkLogs(): Promise<void> {
	const logFiles = existsSync(join(evidenceDir, 'logs'))
		? readdirSync(join(evidenceDir, 'logs'), { recursive: true }).map(path => join(evidenceDir, 'logs', path.toString()))
		: [];
	const rendererLogs = logFiles.filter(path => basename(path) === 'renderer.log');
	const errors = rendererLogs
		.flatMap(path => readFileSync(path, 'utf8').split(/\r?\n/))
		.filter(line => /\[error\].*nyala|nyala.*\[error\]/i.test(line));
	await step('renderer log has no Nyala errors', async () => {
		check(rendererLogs.length > 0, 'Missing renderer logs');
		check(errors.length === 0, errors.slice(0, 5).join('\n'));
		return `${logFiles.length} log file(s) scanned; 0 Nyala errors`;
	});
	await step('No startup requests to the disabled Agent Host', async () => {
		const requests = logFiles
			.filter(path => ['main.log', 'renderer.log'].includes(basename(path)))
			.flatMap(path => readFileSync(path, 'utf8').split(/\r?\n/))
			.filter(line => /AgentHostProcessManager: (?:failed to start|agent host started)|AgentHost:renderer.*Acquiring MessagePort|CopilotCliAgentPluginDiscovery.*Failed to read runtime plugin inventory/i.test(line));
		check(requests.length === 0, `Unexpected Agent Host activity in ${requests.length} log entries`);
		return 'no local Agent Host requests or Copilot runtime inventory failures';
	});
}

const head = installed?.commit ?? spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
const pnpmVersion = execSync('pnpm --version', { cwd: root, encoding: 'utf8' }).trim();
const electronVersionFile = join(root, '.build', 'electron', 'version');
const environment = {
	commit: head,
	app: app || undefined,
	platform: `${process.platform} ${release()} ${process.arch}`,
	node: process.version,
	pnpm: pnpmVersion,
	electron: existsSync(electronVersionFile) ? readFileSync(electronVersionFile, 'utf8').trim() : 'missing',
	evidence: evidenceDir,
};
console.log(JSON.stringify(environment, undefined, '\t'));

// Never reuse a profile or overwrite evidence belonging to another run.
mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
check(lstatSync(evidenceDir).isDirectory() && !readdirSync(evidenceDir).length, 'Expected a new or empty evidence directory');

let failure: unknown;
try {
	if (stress) {
		await runStress();
	} else {
		await main();
	}
} catch (error) {
	failure = error;
	console.log(`FAIL  launch: ${error instanceof Error ? error.message : error}`);
}

const failed = !!failure || results.length === 0 || results.some(result => result.result === 'FAIL');
writeFileSync(join(evidenceDir, 'result.json'), JSON.stringify({ ...environment, result: failed ? 'FAIL' : 'PASS', launchError: failure ? String(failure) : undefined, steps: results }, undefined, '\t'));
console.log(`${failed ? 'FAIL' : 'PASS'}  ${results.filter(result => result.result === 'PASS').length}/${results.length} steps; evidence in ${evidenceDir}`);
process.exitCode = failed ? 1 : 0;
