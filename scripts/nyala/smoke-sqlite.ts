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
// Usage: node --experimental-strip-types scripts/nyala/smoke-sqlite.ts [--app <Nyala Studio.app>] [--evidence <dir>] [--port <n>] [--show-window] [--large-grid] [--large-catalog] [--grid-copy]
// --grid-copy is opt-in on macOS and overwrites the system clipboard.

import { execSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type Browser, type Page } from 'playwright-core';

const root = resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
if (argv.includes('--help')) {
	console.log('Usage: smoke-sqlite.ts [--app <Nyala Studio.app>] [--evidence <dir>] [--port <n>] [--show-window] [--large-grid] [--large-catalog] [--grid-copy]');
	console.log('--grid-copy runs macOS copy checks and overwrites the system clipboard.');
	process.exit(0);
}
const option = (name: string, fallback: string) => {
	const index = argv.indexOf(`--${name}`);
	return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const evidenceDir = resolve(option('evidence', join(tmpdir(), `nyala-sqlite-smoke-${Date.now()}`)));
const port = Number(option('port', '9334'));
const app = option('app', '');
const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
const CONNECTIONS_EMPTY = 'No connections yet. Run "Nyala: Add SQLite Connection" to open an existing database file.';
const QUICK_INPUT = '.quick-input-widget .quick-input-box input';
const QUICK_INPUT_ROW = '.quick-input-widget .quick-input-list .monaco-list-row';
const ROW_LABEL = `${QUICK_INPUT_ROW} .quick-input-list-row > .monaco-icon-label .label-name`;
const FOCUSED_LABEL = `${QUICK_INPUT_ROW}.focused .quick-input-list-row > .monaco-icon-label .label-name`;
const TREE = '[aria-label="Nyala connections"]';
const TREE_ROW = `${TREE} .monaco-list-row`;
const WARNING_MESSAGE = '.notifications-toasts .notification-list-item-message, .monaco-aria-container [role="alert"]';
const STATUS_ITEM = '.part.statusbar [id="workbench.contrib.nyalaStatus"]';
const OUTPUT_PICKER = '.part.panel > .title .nyala-output-picker';
const RUNTIME_OUTPUT = '.output-view .monaco-editor[data-uri="output:nyalaRuntime"]';

interface IStepResult {
	readonly name: string;
	readonly result: 'PASS' | 'FAIL';
	readonly detail: string;
}

interface ISmokeExecution {
	readonly requestId: string;
	readonly queryId: string;
	readonly executionId?: string;
	readonly state: string;
	readonly resultIds: readonly string[];
	readonly sql: string;
	readonly mode: string;
	readonly profileId: string;
	readonly profileName: string;
	readonly error?: string;
}

interface ISmokeContext {
	readonly queryId: string;
	readonly title: string;
	readonly profileId?: string;
	readonly connectionName?: string;
	readonly canExecute: boolean;
}

interface ISmokeConnection {
	readonly profileId: string;
	readonly displayName: string;
	readonly path: string;
	readonly status: string;
	readonly tables: readonly string[];
}

interface ISmokeAPI {
	executions(): ISmokeExecution[];
	execution(queryId: string): ISmokeExecution | undefined;
	connections(): ISmokeConnection[];
	contexts(): ISmokeContext[];
}

const results: IStepResult[] = [];
let page: Page | undefined;

function check(condition: unknown, message: string): asserts condition {
	if (!condition) {
		throw new Error(message);
	}
}

async function until<T>(what: string, fn: () => Promise<T | undefined | false>, timeout = 30_000): Promise<T> {
	const deadline = Date.now() + timeout;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			const value = await fn();
			if (value) {
				return value;
			}
		} catch (error) {
			lastError = error;
		}
		await new Promise(resolve => setTimeout(resolve, 250));
	}
	throw new Error(`timed out waiting for ${what}${lastError ? ` (${lastError})` : ''}`);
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
		await page.screenshot({ path: join(evidenceDir, 'screenshots', 'failure.png'), scale: 'css' }).catch(() => undefined);
		await page.keyboard.press('Escape').catch(() => undefined);
	}
	const file = `${String(results.length).padStart(2, '0')}-${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}.png`;
	await page.screenshot({ path: join(evidenceDir, 'screenshots', file), scale: 'css' }).catch(() => undefined);
	if (results.at(-1)?.result === 'FAIL') {
		throw new Error(`Stopped at ${name}`);
	}
}

function texts(page: Page, selector: string): Promise<string[]> {
	return page.locator(selector).allTextContents();
}

async function openQuickInput(page: Page, value: string): Promise<void> {
	const input = page.locator(QUICK_INPUT);
	for (let attempt = 0; ; attempt++) {
		await page.keyboard.press(`${modifier}+Shift+P`);
		try {
			await input.waitFor({ state: 'visible', timeout: 5_000 });
			break;
		} catch (error) {
			await page.keyboard.press('Escape');
			if (attempt === 4) {
				throw error;
			}
		}
	}
	await input.fill(value);
}

async function pick(page: Page, label: string): Promise<void> {
	await until(`quick input entry '${label}'`, async () => {
		if ((await texts(page, FOCUSED_LABEL))[0] === label) {
			return true;
		}
		if ((await texts(page, ROW_LABEL)).includes(label)) {
			await page.keyboard.press('ArrowDown');
		}
		return false;
	});
	await page.keyboard.press('Enter');
}

async function runCommand(page: Page, label: string): Promise<void> {
	await openQuickInput(page, `>${label}`);
	await pick(page, label);
}

async function api<T>(page: Page, method: keyof ISmokeAPI, args: readonly unknown[] = []): Promise<T> {
	return page.evaluate(({ method, args }) => {
		const smoke = (globalThis as unknown as { nyalaSmoke?: Record<string, (...input: unknown[]) => unknown> }).nyalaSmoke;
		if (!smoke || typeof smoke[method] !== 'function') {
			throw new Error(`nyalaSmoke.${method} is not available`);
		}
		return smoke[method](...args);
	}, { method, args }) as Promise<T>;
}

async function waitForSmokeApi(page: Page): Promise<void> {
	await until('the Nyala smoke API', async () => {
		try {
			return Array.isArray(await api<unknown[]>(page, 'executions'));
		} catch {
			return false;
		}
	}, 30_000);
}

async function addConnection(page: Page, path: string): Promise<void> {
	await runCommand(page, 'Nyala: Add SQLite Connection');
	const input = page.locator(QUICK_INPUT);
	await input.waitFor({ state: 'visible', timeout: 10_000 });
	await until('the SQLite open dialog', async () =>
		(await texts(page, '.quick-input-widget .quick-input-title')).some(text => text.includes('SQLite')) ||
		(await input.inputValue({ timeout: 800 })).startsWith('/'), 12_000);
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

async function connectionRow(page: Page, label: string) {
	const rows = page.locator(TREE_ROW);
	await until(`tree row '${label}'`, async () => {
		const labels = (await texts(page, `${TREE_ROW} .label-name`)).map(text => text.trim());
		return labels.includes(label);
	}, 30_000);
	const index = (await texts(page, `${TREE_ROW} .label-name`)).map(text => text.trim()).indexOf(label);
	check(index >= 0, `tree row '${label}' was not found`);
	return rows.nth(index);
}

async function openTreeMenu(page: Page, label: string) {
	const target = label ? (await connectionRow(page, label)).locator('.label-name') : page.locator('.nyala-connections-empty');
	await target.click({ button: 'right' });
	const actions = page.locator('.context-view .monaco-menu .action-label:not(.separator):visible');
	await actions.first().waitFor({ state: 'visible', timeout: 4_000 });
	return actions;
}

async function pickTreeAction(page: Page, label: string, action: string): Promise<void> {
	const actions = await openTreeMenu(page, label);
	const names = await actions.allTextContents();
	const index = names.indexOf(action);
	check(index !== -1, `missing ${action} for ${label}: ${JSON.stringify(names)}`);
	// Workbench menus deliberately ignore mouse-up during the first 100 ms to prevent accidental selection.
	await actions.nth(index).click({ delay: 160 });
	await actions.first().waitFor({ state: 'hidden', timeout: 4_000 });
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

async function selectConnection(page: Page, label: string): Promise<void> {
	await runCommand(page, 'Nyala: Change Query Connection');
	await until('the connection quick pick', async () => (await texts(page, ROW_LABEL)).includes(label), 20_000);
	await page.locator(QUICK_INPUT).fill(label);
	await pick(page, label);
}

async function checkQueryTabs(page: Page, expected: string[]): Promise<void> {
	const names = await texts(page, '.part.editor .tabs-container .tab .label-name');
	check(JSON.stringify(names) === JSON.stringify(expected), `expected tabs ${JSON.stringify(expected)}, got ${JSON.stringify(names)}`);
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

async function chooseSqlFile(page: Page, key: string, path: string): Promise<void> {
	await page.keyboard.press(`${modifier}+${key}`);
	const input = page.locator(QUICK_INPUT);
	await input.waitFor({ state: 'visible', timeout: 7_000 });
	await until('the file picker default path', async () => (await input.inputValue({ timeout: 800 })).includes('/'), 5_000);
	await input.fill(path);
	// The simple picker switches folders asynchronously. Wait for the target directory
	// before confirming a new file, just as we wait for an existing file to appear.
	const entry = existsSync(path) ? basename(path) : 'existing.sql';
	await until('the SQL fixture directory', async () =>
		await input.inputValue({ timeout: 800 }) === path && (await texts(page, ROW_LABEL)).includes(entry), 6_000);
	await page.keyboard.press('Enter');
}

async function expectSavedFile(page: Page, path: string, text: string): Promise<void> {
	await until(`saved ${basename(path)}`, async () => existsSync(path) && readFileSync(path, 'utf8') === text &&
		(await texts(page, '.part.editor .tab.active:not(.dirty) .label-name'))[0] === basename(path), 8_000);
}

async function focusEditor(page: Page): Promise<void> {
	await page.locator('.part.editor .monaco-editor').first().click({ position: { x: 80, y: 80 } });
}

async function replaceEditorText(page: Page, text: string): Promise<void> {
	await focusEditor(page);
	await page.keyboard.press(`${modifier}+A`);
	await page.keyboard.insertText(text);
}

async function executeAndWait(page: Page, queryId: string, previousRequestId: string | undefined, key: string): Promise<ISmokeExecution> {
	await page.keyboard.press(key);
	return until('a terminal execution', async () => {
		const execution = await api<ISmokeExecution | undefined>(page, 'execution', [queryId]);
		if (!execution || execution.requestId === previousRequestId) {
			return undefined;
		}
		return ['completed', 'failed', 'cancelled', 'unknown'].includes(execution.state) ? execution : undefined;
	}, 60_000);
}

async function expectResult(page: Page, name: string, value: string): Promise<void> {
	await until('a visible result column and value', async () =>
		(await texts(page, '.nyala-results-column'))[0] === name && (await texts(page, '.nyala-results-cell'))[0] === value, 12_000);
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

async function whenRestored(page: Page): Promise<void> {
	await page.locator('.monaco-workbench .part.statusbar').first().waitFor({ state: 'visible', timeout: 120_000 });
	await page.locator(STATUS_ITEM).first().waitFor({ state: 'visible', timeout: 60_000 });
	await waitForSmokeApi(page);
}

async function reloadWindow(page: Page): Promise<void> {
	await page.evaluate(() => { (globalThis as Record<string, unknown>).nyalaSmokeReloadMarker = true; });
	await runCommand(page, 'Developer: Reload Window');
	await until('the window to reload', async () => !(await page.evaluate(() => (globalThis as Record<string, unknown>).nyalaSmokeReloadMarker)), 60_000);
	await whenRestored(page);
}

async function isPortOpen(): Promise<boolean> {
	try {
		await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) });
		return true;
	} catch {
		return false;
	}
}

function launch(): ChildProcess {
	const electronArgs = [
		// Code OSS only honors hidden windows for test entry points. Keep the workbench alive for the external driver.
		...(argv.includes('--show-window') ? [] : ['--hidden-window', `--extensionTestsPath=${import.meta.filename}`, '--disable-extension=vscode.vscode-api-tests']),
		`--user-data-dir=${join(evidenceDir, 'user-data')}`,
		`--extensions-dir=${join(evidenceDir, 'extensions')}`,
		`--logsPath=${join(evidenceDir, 'logs')}`,
		`--remote-debugging-port=${port}`,
		`--log-net-log=${join(evidenceDir, 'netlog.json')}`,
		'--enable-smoke-test-driver',
		'--use-inmemory-secretstorage',
		`--shared-data-dir=${join(evidenceDir, 'shared-data')}`,
		'--disable-gpu',
		'--skip-welcome',
		'--skip-release-notes',
		'--disable-telemetry',
		'--disable-updates',
		'--disable-experiments',
		'--disable-workspace-trust',
	];
	const output = openSync(join(evidenceDir, 'launcher.log'), 'w');
	if (app) {
		const executable = resolve(app, 'Contents', 'MacOS', 'Nyala Studio');
		check(process.platform === 'darwin' && existsSync(executable), `Expected a macOS Nyala Studio app at ${app}`);
		const env = { ...process.env };
		delete env.VSCODE_DEV;
		delete env.VSCODE_PORTABLE;
		delete env.VSCODE_APPDATA;
		delete env.ELECTRON_RUN_AS_NODE;
		delete env.NYALA_RUNTIME_PATH;
		return spawn(executable, electronArgs, { cwd: evidenceDir, env, stdio: ['ignore', output, output], detached: true });
	}
	if (process.platform === 'win32') {
		check(electronArgs.every(arg => !/[\s"]/.test(arg)), `cmd.exe arguments must not contain spaces or quotes: ${evidenceDir}`);
		const command = [join('scripts', 'code.bat'), ...electronArgs].join(' ');
		return spawn('cmd.exe', ['/d', '/s', '/c', `"${command}"`], { cwd: root, stdio: ['ignore', output, output], windowsVerbatimArguments: true });
	}
	return spawn(join(root, 'scripts', 'code.sh'), electronArgs, { cwd: root, stdio: ['ignore', output, output], detached: true });
}

function stop(launcher: ChildProcess): void {
	if (launcher.pid === undefined || launcher.exitCode !== null) {
		return;
	}
	if (process.platform === 'win32') {
		spawnSync('taskkill', ['/PID', String(launcher.pid), '/T', '/F'], { stdio: 'ignore' });
	} else {
		process.kill(-launcher.pid, 'SIGTERM');
	}
}

async function connect(): Promise<{ browser: Browser; page: Page }> {
	await until(`CDP endpoint on port ${port}`, isPortOpen, 180_000);
	const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
	const page = await until('workbench page', async () => browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().includes('/workbench')), 60_000);
	return { browser, page };
}

async function closeWindow(page: Page, launcher: ChildProcess): Promise<boolean> {
	if (launcher.exitCode !== null) {
		return true;
	}
	const exited = new Promise<boolean>(resolve => launcher.once('exit', () => resolve(true)));
	try {
		if (process.platform === 'darwin') {
			await page.keyboard.press('Meta+q');
		} else {
			await runCommand(page, 'Close Window');
		}
	} catch {
		// The CDP connection may close before the quit key-up reaches the renderer.
		// Only the launcher's exit establishes that shutdown finished.
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<boolean>(resolve => timer = setTimeout(() => resolve(false), 30_000));
	try {
		return await Promise.race([exited, timedOut]);
	} finally {
		clearTimeout(timer);
	}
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
async function checkLargeCatalog(page: Page): Promise<string> {
	const path = join(evidenceDir, 'fixtures', 'catalog.sqlite');
	const db = new DatabaseSync(path);
	try {
		db.exec('BEGIN');
		for (let i = 1; i <= 1001; i++) {
			db.exec(`CREATE TABLE catalog_${String(i).padStart(4, '0')}(value_${i} TEXT)`);
		}
		db.exec('CREATE VIEW catalog_view AS SELECT * FROM catalog_1001; CREATE INDEX catalog_index ON catalog_1001(value_1001); COMMIT');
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
	await connectionRow(page, 'catalog_0001');

	const tree = page.locator(TREE);
	const more = tree.locator('.label-name').filter({ hasText: /^Load More/ });
	const tail = tree.getByRole('treeitem', { name: 'catalog_1001', exact: true });
	const loadTail = async () => {
		// End reveals the actual final rows. Absence from an offscreen DOM is not evidence of paging.
		await tree.press('End');
		await more.waitFor({ timeout: 10_000 });
		const boundary = await connectionRow(page, 'catalog_1000');
		check(await boundary.getAttribute('aria-posinset') === '1000' && !await tail.count(), 'expected 1000 tables before Load More');
		await more.click();
		await tail.waitFor({ timeout: 10_000 });
		check(await tail.getAttribute('aria-posinset') === '1001' && await tail.getAttribute('aria-setsize') === '1001' && !await more.count(), 'duplicate or incomplete second page');
		await setExpanded('catalog_1001', true);
		await connectionRow(page, 'value_1001');
	};
	await loadTail();
	await pickTreeAction(page, 'catalog_1001', 'Refresh');
	await loadTail();
	return 'Views and Indexes visible, 1000 tables plus Load More, table 1001 expanded before and after Refresh';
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
async function checkLargeGrid(page: Page, launcher: ChildProcess, query: string, width: 20 | 100): Promise<string> {
	const group = launcher.pid;
	check(process.platform === 'darwin' && group, '--large-grid requires a macOS test process group');
	const samples: { rendererKiB: number; runtimeKiB: number; ms: number }[] = [];
	const start = Date.now();
	const sample = () => {
		const processes = spawnSync('ps', ['-axo', 'pgid=,rss=,comm='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
		let rendererKiB = 0;
		let runtimeKiB = 0;
		for (const line of processes.stdout.split('\n')) {
			const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
			if (!match || Number(match[1]) !== group) {
				continue;
			}
			if (match[3].endsWith('Helper (Renderer)')) {
				rendererKiB += Number(match[2]);
			} else if (match[3].endsWith('/nyala-runtime')) {
				runtimeKiB += Number(match[2]);
			}
		}
		samples.push({ rendererKiB, runtimeKiB, ms: Date.now() - start });
	};
	const columns = Array.from({ length: width }, (_, index) => (index % 4 === 0 ? '\n  ' : '') + 'x+' + index + ' AS col_' + (index + 1));
	await replaceEditorText(page, 'WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000)\nSELECT' + columns.join(', ') + '\nFROM n;');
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
		const metrics = await page.evaluate(async width => {
			const grid = document.querySelector<HTMLElement>('.nyala-results-table-container')!;
			let peakRows = 0;
			let peakCells = 0;
			let pages = 0;
			let end = 0;
			let maxCached = 0;
			const started = performance.now();
			const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
			for (;;) {
				await frame();
				const summary = document.querySelector('.nyala-results-status')?.textContent ?? '';
				if (performance.now() - started > 150_000 || document.querySelector('.nyala-results-message')) {
					throw new Error('Grid stopped at ' + end + ': ' + summary);
				}
				const range = /Rows (\d+)\u2013(\d+)/.exec(summary);
				if (!range || Number(range[2]) === end) {
					continue;
				}
				const previous = end;
				end = Number(range[2]);
				pages++;
				if (end !== (previous ? Math.min(100000, previous + (width === 20 ? 500 : 200)) : 100)) {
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
				if (end === 100000) {
					grid.scrollLeft = grid.scrollWidth;
					break;
				}
			}
			await frame();
			await frame();
			const last = grid.querySelector('[aria-rowindex="100001"] [aria-colindex="' + (width + 1) + '"]')?.textContent;
			return { pages, maxCached, peakRows, peakCells, last, elapsedMs: Math.round(performance.now() - started) };
		}, width);
		check(metrics.last === String(100000 + width - 1) && metrics.maxCached <= 4000 && metrics.peakRows < 50 && metrics.peakCells < 500, 'grid bounds: ' + JSON.stringify(metrics));
		check(await copyButton.isDisabled(), 'selection survived eviction of the first row');
		const after = await api<ISmokeExecution>(page, 'execution', [query]);
		check(active.requestId !== before.requestId && active.requestId === after.requestId && after.state === 'completed', 'large grid query did not complete');
		sample();
		const runtimeKiB = Math.max(...samples.map(s => s.runtimeKiB));
		const rendererKiB = Math.max(...samples.map(s => s.rendererKiB));
		check(runtimeKiB > 0 && rendererKiB > 0, 'missing RSS samples');
		if (width === 100) {
			check(metrics.maxCached < 4000, 'wide result did not trigger the byte budget');
		}
		const summary = { width, firstMs, ...metrics, runtimeKiB, rendererKiB };
		const label = width === 20 ? 'large-grid' : 'wide-grid';
		writeFileSync(join(evidenceDir, label + '.json'), JSON.stringify({ summary, samples }, null, 2));
		await page.screenshot({ path: join(evidenceDir, 'screenshots', label + '.png'), scale: 'css', animations: 'disabled' });
		return JSON.stringify(summary);
	} finally {
		clearInterval(timer);
	}
}

async function main(): Promise<void> {
	mkdirSync(join(evidenceDir, 'screenshots'), { recursive: true });
	if (argv.includes('--grid-copy')) {
		check(process.platform === 'darwin', '--grid-copy requires macOS and pbpaste');
		console.warn('--grid-copy will overwrite the system clipboard.');
	}
	mkdirSync(join(evidenceDir, 'fixtures'), { recursive: true });
	const databaseA = createFixture('fixture-a.sqlite', 'A');
	const databaseB = createFixture('fixture-b.sqlite', 'B');
	const sqlPath = join(evidenceDir, 'fixtures', '\u5ba2\u6237\u67e5\u8be2.sql');
	const savedSql = 'SELECT label FROM source_marker;';
	check(!(await isPortOpen()), `port ${port} is already serving CDP; refusing to drive another application`);

	const user = join(evidenceDir, 'user-data', 'User');
	mkdirSync(user, { recursive: true });
	writeFileSync(join(user, 'settings.json'), JSON.stringify({ 'files.simpleDialog.enable': true, 'window.dialogStyle': 'custom', 'window.menuStyle': 'custom', 'workbench.secondarySideBar.defaultVisibility': 'hidden' }));
	const launcher = launch();
	let browser: Browser | undefined;
	try {
		({ browser, page } = await connect());
		await whenRestored(page);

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
			await page.screenshot({ path: join(evidenceDir, 'screenshots', 'connection-menu.png'), scale: 'css', animations: 'disabled' });
			await page.keyboard.press('Escape');
			return labels.join(', ');
		});

		let queryA = '';
		let requestA: string | undefined;
		await step('A3 bind query A and execute the statement under the cursor', async page => {
			queryA = await newQuery(page);
			await checkQueryTabs(page, ['Query 1']);
			await selectConnection(page, basename(databaseA));
			await replaceEditorText(page, 'SELECT label FROM source_marker;\nSELECT 42 AS answer;');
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

		await step('A3 execute the script and preserve result order', async page => {
			const execution = await executeAndWait(page, queryA, requestA, `Shift+${modifier}+Enter`);
			requestA = execution.requestId;
			check(execution.sql === 'SELECT label FROM source_marker;\nSELECT 42 AS answer;', `sql: ${execution.sql}`);
			check(execution.mode === 'script', `mode: ${execution.mode}`);
			check(execution.resultIds.length === 2, `result ids: ${JSON.stringify(execution.resultIds)}`);
			await expectResult(page, 'label', 'A');
			await page.getByRole('button', { name: 'Next Result', exact: true }).click({ timeout: 8_000 });
			await expectResult(page, 'answer', '42');
			return `${execution.resultIds.length} results in order: A, 42`;
		});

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

		if (argv.includes('--large-grid')) {
			await step('N-205 stream 100000 rows by 20 columns through the virtual grid', page => checkLargeGrid(page, launcher, queryB, 20));
			await step('N-205 enforce byte limits across 100000 rows by 100 columns', page => checkLargeGrid(page, launcher, queryB, 100));
		}

		if (argv.includes('--grid-copy')) {
			await step('N-205 copy a cell and TSV rectangles with optional headers', page => checkGridCopy(page, queryB));
		}

		await step('B3 cancel a running query and run again', async page => {
			await replaceEditorText(page, 'WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n) SELECT count(*) FROM n;');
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
			await chooseSqlFile(page, 's', existing);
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
			await chooseSqlFile(page, 's', sqlPath);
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
			await chooseSqlFile(page, 's', generated);
			await expectSavedFile(page, generated, 'SELECT * FROM "source_marker";');
			await page.locator('.part.editor .tab .label-name').filter({ hasText: /^Query 1$/ }).click();
			const multiline = 'SELECT \'\u4e2d\u6587\';\nSELECT 1;';
			await replaceEditorText(page, multiline);
			const copy = join(evidenceDir, 'fixtures', 'copy.sql');
			await chooseSqlFile(page, 'Shift+s', copy);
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
			await page.screenshot({ path: join(evidenceDir, 'screenshots', 'output-menu.png'), scale: 'css', animations: 'disabled' });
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
			await page.screenshot({ path: join(evidenceDir, 'screenshots', 'restored-files.png'), scale: 'css', animations: 'disabled' });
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
			await page.screenshot({ path: join(evidenceDir, 'screenshots', 'tree-restored.png'), scale: 'css', animations: 'disabled' });
			return 'both profiles reconnected, A restored through the selected column';
		});

		await step('Reload defaults to Nyala Runtime after viewing Window', async page => {
			await page.locator(OUTPUT_PICKER).filter({ hasText: 'Nyala Runtime' }).waitFor({ timeout: 5_000 });
			await page.locator(RUNTIME_OUTPUT).waitFor({ timeout: 5_000 });
			return 'the Output label and editor both point to the runtime log';
		});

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
			await page.screenshot({ path: join(evidenceDir, 'screenshots', 'save-query.png'), scale: 'css', animations: 'disabled' });
			return 'restored file returned B, manual switch returned A';
		});

		await step('N-206 cancel closing an edited SQL file, then save on close', async page => {
			const edit = 'SELECT 77;';
			await replaceEditorText(page, edit);
			const save = page.locator('.monaco-dialog-box .monaco-button').filter({ hasText: /^Save$/ });
			await page.keyboard.press(`${modifier}+w`);
			await save.waitFor({ timeout: 5_000 });
			await page.keyboard.press('Escape');
			await save.waitFor({ state: 'hidden', timeout: 5_000 });
			check(readFileSync(sqlPath, 'utf8') === savedSql, 'cancelled close changed the file');
			check((await texts(page, '.part.editor .tab.active.dirty .label-name'))[0] === basename(sqlPath), 'cancelled close lost the dirty editor');
			await page.keyboard.press(`${modifier}+w`);
			await save.click({ timeout: 5_000 });
			await until('saved file and closed tab', async () => readFileSync(sqlPath, 'utf8') === edit &&
				!(await texts(page, '.part.editor .tab .label-name')).includes(basename(sqlPath)), 6_000);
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
			await page.screenshot({ path: join(evidenceDir, 'screenshots', 'draft-restored.png'), scale: 'css', animations: 'disabled' });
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
			await buttons.filter({ hasText: /^Don.t Save$/ }).click({ timeout: 5_000 });
			// The draft was restored to the left of both untitled tabs, taking the first number.
			await checkQueryTabs(page, ['copy.sql', 'source_marker.sql', 'Query 2', 'Query 3']);
			await reloadWindow(page);
			await checkQueryTabs(page, restoredTabs.filter(name => name !== basename(sqlPath)));
			check(!draftFiles().length && !(await visibleSql()).includes('\u8349\u7a3f'), 'cleared draft returned');
			return 'the editor kept its text, saved SQL was untouched and the discarded draft stayed gone';
		});

		if (argv.includes('--large-catalog')) {
			await step('N-201 page and refresh a large SQLite catalog', checkLargeCatalog);
		}
	} finally {
		const closed = page && results.at(-1)?.result !== 'FAIL' ? await closeWindow(page, launcher) : false;
		console.log(`window ${closed ? 'closed' : 'did not close; stopping the launcher'}`);
		await browser?.close().catch(() => undefined);
		stop(launcher);
	}

	const logFiles = existsSync(join(evidenceDir, 'logs'))
		? readdirSync(join(evidenceDir, 'logs'), { recursive: true }).map(path => join(evidenceDir, 'logs', path.toString()))
		: [];
	const errors = logFiles
		.filter(path => basename(path) === 'renderer.log')
		.flatMap(path => readFileSync(path, 'utf8').split(/\r?\n/))
		.filter(line => /\[error\].*nyala|nyala.*\[error\]/i.test(line));
	await step('renderer log has no Nyala errors', async () => {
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

const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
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

let failure: unknown;
try {
	await main();
} catch (error) {
	failure = error;
	console.log(`FAIL  launch: ${error instanceof Error ? error.message : error}`);
}

const failed = !!failure || results.length === 0 || results.some(result => result.result === 'FAIL');
writeFileSync(join(evidenceDir, 'result.json'), JSON.stringify({ ...environment, result: failed ? 'FAIL' : 'PASS', launchError: failure ? String(failure) : undefined, steps: results }, undefined, '\t'));
console.log(`${failed ? 'FAIL' : 'PASS'}  ${results.filter(result => result.result === 'PASS').length}/${results.length} steps; evidence in ${evidenceDir}`);
process.exitCode = failed ? 1 : 0;
