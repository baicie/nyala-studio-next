/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Shared Playwright driver for the native SQL smoke suites. Each suite uses an isolated profile.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { chromium, type Browser, type Page } from 'playwright-core';
import { startCommitFault } from './commit-fault.ts';

const root = resolve(import.meta.dirname, '..', '..');
export const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
export const QUICK_INPUT = '.quick-input-widget .quick-input-box input';
const QUICK_INPUT_ROW = '.quick-input-widget .quick-input-list .monaco-list-row';
export const ROW_LABEL = `${QUICK_INPUT_ROW} .quick-input-list-row > .monaco-icon-label .label-name`;
const FOCUSED_LABEL = `${QUICK_INPUT_ROW}.focused .quick-input-list-row > .monaco-icon-label .label-name`;
export const TREE = '[aria-label="Nyala connections"]';
export const TREE_ROW = `${TREE} .monaco-list-row`;
const STATUS_ITEM = '.part.statusbar [id="workbench.contrib.nyalaStatus"]';

export interface ISmokeExecution {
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

export interface ISmokeContext {
	readonly queryId: string;
	readonly title: string;
	readonly profileId?: string;
	readonly connectionName?: string;
	readonly canExecute: boolean;
	readonly transactionState: string;
	readonly transactionId?: string;
}

export interface ISmokeConnection {
	readonly profileId: string;
	readonly displayName: string;
	readonly path?: string;
	readonly status: string;
	readonly tables: readonly string[];
}

interface ISmokeAPI {
	executions(): ISmokeExecution[];
	execution(queryId: string): ISmokeExecution | undefined;
	connections(): ISmokeConnection[];
	contexts(): ISmokeContext[];
}

export function check(condition: unknown, message: string): asserts condition {
	if (!condition) {
		throw new Error(message);
	}
}

export async function until<T>(what: string, fn: () => Promise<T | undefined | false>, timeout = 30_000): Promise<T> {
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

export function texts(page: Page, selector: string): Promise<string[]> {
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

export async function pick(page: Page, label: string): Promise<void> {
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

export async function runCommand(page: Page, label: string): Promise<void> {
	await openQuickInput(page, `>${label}`);
	await pick(page, label);
}

export async function api<T>(page: Page, method: keyof ISmokeAPI, args: readonly unknown[] = []): Promise<T> {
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

export async function connectionRow(page: Page, label: string) {
	const rows = page.locator(TREE_ROW);
	await until(`tree row '${label}'`, async () => {
		const labels = (await texts(page, `${TREE_ROW} .label-name`)).map(text => text.trim());
		return labels.includes(label);
	}, 30_000);
	const index = (await texts(page, `${TREE_ROW} .label-name`)).map(text => text.trim()).indexOf(label);
	check(index >= 0, `tree row '${label}' was not found`);
	return rows.nth(index);
}

export async function openTreeMenu(page: Page, label: string) {
	const target = label ? (await connectionRow(page, label)).locator('.label-name') : page.locator('.nyala-connections-empty');
	await target.click({ button: 'right' });
	const actions = page.locator('.context-view .monaco-menu .action-label:not(.separator):visible');
	await actions.first().waitFor({ state: 'visible', timeout: 4_000 });
	return actions;
}

export async function pickTreeAction(page: Page, label: string, action: string): Promise<void> {
	const actions = await openTreeMenu(page, label);
	const names = await actions.allTextContents();
	const index = names.indexOf(action);
	check(index !== -1, `missing ${action} for ${label}: ${JSON.stringify(names)}`);
	// Workbench menus deliberately ignore mouse-up during the first 100 ms to prevent accidental selection.
	await actions.nth(index).click({ delay: 160 });
	await actions.first().waitFor({ state: 'hidden', timeout: 4_000 });
}

export async function selectConnection(page: Page, label: string): Promise<void> {
	await runCommand(page, 'Nyala: Change Query Connection');
	await until('the connection quick pick', async () => (await texts(page, ROW_LABEL)).includes(label), 20_000);
	await page.locator(QUICK_INPUT).fill(label);
	await pick(page, label);
}

export async function focusEditor(page: Page): Promise<void> {
	await page.locator('.part.editor .monaco-editor').first().click({ position: { x: 80, y: 80 } });
}

export async function replaceEditorText(page: Page, text: string): Promise<void> {
	await focusEditor(page);
	await page.keyboard.press(`${modifier}+A`);
	await page.keyboard.insertText(text);
}

export async function executeAndWait(page: Page, queryId: string, previousRequestId: string | undefined, key: string): Promise<ISmokeExecution> {
	await page.keyboard.press(key);
	return until('a terminal execution', async () => {
		const execution = await api<ISmokeExecution | undefined>(page, 'execution', [queryId]);
		if (!execution || execution.requestId === previousRequestId) {
			return undefined;
		}
		return ['completed', 'failed', 'cancelled', 'unknown'].includes(execution.state) ? execution : undefined;
	}, 60_000);
}

export async function expectResult(page: Page, name: string, value: string): Promise<void> {
	await until('a visible result column and value', async () =>
		(await texts(page, '.nyala-results-column'))[0] === name && (await texts(page, '.nyala-results-cell'))[0] === value, 12_000);
}

export async function whenRestored(page: Page): Promise<void> {
	await page.locator('.monaco-workbench .part.statusbar').first().waitFor({ state: 'visible', timeout: 120_000 });
	await page.locator(STATUS_ITEM).first().waitFor({ state: 'visible', timeout: 60_000 });
	await waitForSmokeApi(page);
}

export async function isPortOpen(port: number): Promise<boolean> {
	try {
		await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1_000) });
		return true;
	} catch {
		return false;
	}
}

// On Darwin the main IPC socket lives under user-data and its absolute path
// must fit in 103 bytes. Leave room for the per-run name and socket suffix.
export function smokeTempRoot(parent = tmpdir(), platform = process.platform): string {
	return platform === 'darwin' && Buffer.byteLength(parent) + 64 > 103 ? '/private/tmp' : parent;
}

/** Resolve only the packaged desktop and its own sidecar. Portable mode overrides --user-data-dir. */
export function packagedSmokeApp(app: string, platform = process.platform) {
	check(platform === 'win32' || platform === 'darwin', 'Expected a macOS or Windows desktop installation');
	check(lstatSync(resolve(app)).isDirectory(), 'Expected an installed application directory');
	const root = realpathSync.native(app);
	const windows = platform === 'win32';
	const portable = windows ? join(root, 'data') : join(root, '..', 'nyala-studio-portable-data');
	check(!lstatSync(portable, { throwIfNoEntry: false }), 'Refusing to run smoke with an existing portable profile');
	const resources = windows ? join(root, 'resources', 'app') : join(root, 'Contents', 'Resources', 'app');
	const executable = windows ? join(root, 'Nyala Studio.exe') : join(root, 'Contents', 'MacOS', 'Nyala Studio');
	const runtime = windows ? join(root, 'nyala-runtime.exe') : join(root, 'Contents', 'MacOS', 'nyala-runtime');
	const workbench = join(resources, 'out', 'vs', 'code', 'electron-browser', 'workbench', 'workbench.html');
	for (const path of [executable, runtime, workbench, join(resources, 'product.json')]) {
		check(lstatSync(path, { throwIfNoEntry: false })?.isFile(), `Missing packaged file or unexpected link: ${path}`);
	}
	const product = JSON.parse(readFileSync(join(resources, 'product.json'), 'utf8'));
	const commit: unknown = product.commit;
	check(product.nameShort === 'Nyala Studio' && product.applicationName === 'nyala-studio' &&
		(product.portable === undefined || (!windows && product.portable === 'nyala-studio-portable-data')) &&
		typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit), 'Invalid Nyala Studio package identity');
	return { executable, workbench, commit };
}

/** Reject unrelated CDP targets before sending any commands or keystrokes. */
export function checkWorkbench(url: string, workbench: string, windows = process.platform === 'win32'): void {
	const location = new URL(url);
	check(location.protocol === 'vscode-file:' && location.host === 'vscode-app', 'Unexpected Workbench origin');
	const loaded = fileURLToPath('file://' + location.pathname, { windows });
	check((windows ? win32 : posix).relative(loaded, workbench) === '', 'Unexpected Workbench installation');
}

export function launch(app: string, evidenceDir: string, port: number, entry: string, showWindow = false): ChildProcess {
	const electronArgs = [
		// Code OSS only honors hidden windows for test entry points. Keep the workbench alive for the external driver.
		...(showWindow ? [] : ['--hidden-window', `--extensionTestsPath=${entry}`, '--disable-extension=vscode.vscode-api-tests']),
		// Keep the hosted Windows desktop responsive while the test window is hidden.
		...(!showWindow && process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true'
			? ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows']
			: []),
		`--user-data-dir=${join(evidenceDir, 'user-data')}`,
		`--extensions-dir=${join(evidenceDir, 'extensions')}`,
		`--logsPath=${join(evidenceDir, 'logs')}`,
		`--remote-debugging-port=${port}`,
		`--log-net-log=${join(evidenceDir, 'netlog.json')}`,
		'--enable-smoke-test-driver',
		'--use-inmemory-secretstorage',
		`--shared-data-dir=${join(evidenceDir, 'shared-data')}`,
		'--disable-gpu',
		'--locale=en',
		'--skip-welcome',
		'--skip-release-notes',
		'--disable-telemetry',
		'--disable-updates',
		'--disable-experiments',
		'--disable-workspace-trust',
	];
	const output = openSync(join(evidenceDir, 'launcher.log'), 'w');
	try {
		if (app) {
			const { executable } = packagedSmokeApp(app);
			const env = { ...process.env };
			for (const key of Object.keys(env)) {
				if (['VSCODE_DEV', 'VSCODE_PORTABLE', 'VSCODE_APPDATA', 'ELECTRON_RUN_AS_NODE', 'NYALA_RUNTIME_PATH'].includes(key.toUpperCase())) {
					delete env[key];
				}
			}
			return spawn(executable, electronArgs, { cwd: evidenceDir, env, stdio: ['ignore', output, output], detached: process.platform !== 'win32', windowsHide: true });
		}
		if (process.platform === 'win32') {
			check(electronArgs.every(arg => !/[\s"]/.test(arg)), `cmd.exe arguments must not contain spaces or quotes: ${evidenceDir}`);
			const command = [join('scripts', 'code.bat'), ...electronArgs].join(' ');
			return spawn('cmd.exe', ['/d', '/s', '/c', `"${command}"`], { cwd: root, stdio: ['ignore', output, output], windowsVerbatimArguments: true });
		}
		return spawn(join(root, 'scripts', 'code.sh'), electronArgs, { cwd: root, stdio: ['ignore', output, output], detached: true });
	} finally {
		closeSync(output);
	}
}

export function stop(launcher: ChildProcess): void {
	if (launcher.pid === undefined || launcher.exitCode !== null || launcher.signalCode !== null) {
		return;
	}
	if (process.platform === 'win32') {
		spawnSync('taskkill', ['/PID', String(launcher.pid), '/T', '/F'], { stdio: 'ignore' });
	} else {
		process.kill(-launcher.pid, 'SIGTERM');
	}
}

export async function connect(port: number): Promise<{ browser: Browser; page: Page }> {
	await until(`CDP endpoint on port ${port}`, () => isPortOpen(port), 180_000);
	const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
	const page = await until('workbench page', async () => browser.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().includes('/workbench')), 60_000);
	return { browser, page };
}

export async function closeWindow(page: Page, launcher: ChildProcess): Promise<boolean> {
	if (launcher.exitCode !== null || launcher.signalCode !== null) {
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

export async function expand(page: Page, label: string, open = true): Promise<void> {
	const row = await connectionRow(page, label);
	if (await row.getAttribute('aria-expanded') !== String(open)) {
		await row.locator('.monaco-tl-twistie').click();
	}
}

export function checkExecution(result: ISmokeExecution, tab: ISmokeContext, sql: string, error?: RegExp): void {
	check(result.profileId === tab.profileId && result.profileName === tab.connectionName, 'Execution used a different database');
	check(result.sql === sql, 'Statement changed on execution');
	if (error) {
		check(result.state === 'failed' && error.test(result.error ?? ''), 'Expected a specific query denial');
	} else {
		check(result.state === 'completed', 'Query did not complete');
	}
}

export async function executeCurrent(page: Page, tab: ISmokeContext, sql: string, error?: RegExp): Promise<void> {
	const previous = await api<ISmokeExecution | undefined>(page, 'execution', [tab.queryId]);
	const result = await executeAndWait(page, tab.queryId, previous?.requestId, `${modifier}+Enter`);
	checkExecution(result, tab, sql, error);
}

export async function execute(page: Page, tab: ISmokeContext, sql: string, error?: RegExp): Promise<void> {
	await replaceEditorText(page, sql);
	await executeCurrent(page, tab, sql, error);
}

export async function complete(page: Page, tab: ISmokeContext, prefix: string, suffix: string, label: string, expectedSql: string, forbidden?: string): Promise<void> {
	const previous = await api<ISmokeExecution>(page, 'execution', [tab.queryId]);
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
	check((await api<ISmokeExecution>(page, 'execution', [tab.queryId])).requestId === previous.requestId, 'Completion ran SQL automatically');
	await executeCurrent(page, tab, expectedSql);
}

export async function explain(page: Page, tab: ISmokeContext, sql: string, error?: RegExp): Promise<void> {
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

export async function exportResults(page: Page, tab: ISmokeContext, evidenceDir: string, driver: 'mysql' | 'postgresql'): Promise<void> {
	const directory = join(evidenceDir, 'exports');
	mkdirSync(directory);
	const length = 4501;
	const id = '9223372036854775807';
	// Capture a statement timestamp from the grid. A silent re-execution would change it.
	await execute(page, tab, driver === 'mysql'
		? 'SELECT r.n AS row_no, NOW(6) AS stamp, e.id, r.note, e.optional AS missing FROM export_rows r CROSS JOIN events e ORDER BY r.n;'
		: `SELECT n AS row_no, now()::text AS stamp, ${id}::bigint AS id, E'=x,"\u96ea"\\ny' AS note, NULL::text AS missing FROM generate_series(1, ${length}) AS n ORDER BY n;`);
	await expectResult(page, 'row_no', '1');
	const stamp = (await texts(page, '.nyala-results-cell'))[1];
	check(/^\d{4}-\d{2}-\d{2} /.test(stamp), 'Missing statement timestamp');
	const record = () => api<ISmokeExecution>(page, 'execution', [tab.queryId]);
	const before = await record();
	const firstPage = async () => {
		const current = await record();
		check(current.requestId === before.requestId && current.resultIds[0] === before.resultIds[0], 'Export replaced the original query or result');
		check(/Rows 1\u2013100\b/.test((await texts(page, '.nyala-results-status'))[0]), 'Expected only the first page in the grid');
	};
	await firstPage();
	const csv = await saveExport(page, directory, 'csv');
	const lines = Array.from({ length }, (_, i) => `${i + 1},"${stamp}",${id},"'=x,""\u96ea""\ny",\r\n`);
	check(csv === '"row_no","stamp","id","note","missing"\r\n' + lines.join(''), 'CSV rows, escaping or formula protection changed');
	await firstPage();
	const json = JSON.parse(await saveExport(page, directory, 'json'));
	const types = driver === 'mysql' ? ['INT', 'DATETIME', 'BIGINT', 'VARCHAR', 'VARCHAR'] : ['int4', 'text', 'int8', 'text', 'text'];
	const columns = ['row_no', 'stamp', 'id', 'note', 'missing'].map((name, ordinal) => ({ ordinal, name, nativeType: types[ordinal] }));
	const rows = Array.from({ length }, (_, i) => [
		{ type: 'int64', text: String(i + 1) }, { type: 'string', value: stamp }, { type: 'int64', text: id },
		{ type: 'string', value: '=x,"\u96ea"\ny' }, { type: 'null' },
	]);
	check(isDeepStrictEqual(json, { columns, rows }), 'JSON metadata or tagged rows changed');
	await firstPage();
}

async function startLongRead(page: Page, tab: ISmokeContext, mysql: boolean): Promise<ISmokeExecution> {
	const sql = mysql ? 'SELECT SLEEP(20);' : 'SELECT 1 FROM pg_sleep(20);';
	const record = () => api<ISmokeExecution | undefined>(page, 'execution', [tab.queryId]);
	const prior = await record();
	await replaceEditorText(page, sql);
	await page.keyboard.press(`${modifier}+Enter`);
	// The toolbar is rebuilt as the request goes from queued to running.
	return until('the new read to start', async () => {
		const next = await record();
		return next && next.sql === sql && next.requestId !== prior?.requestId && next.state === 'running' && next;
	}, 8_000);
}

export async function cancelRead(page: Page, tab: ISmokeContext, mysql: boolean): Promise<void> {
	const pending = await startLongRead(page, tab, mysql);
	await page.getByRole('button', { name: 'Cancel Query', exact: true }).click({ timeout: 7_000 });
	await until('confirmed cancellation of the same read', async () => {
		const current = await api<ISmokeExecution>(page, 'execution', [tab.queryId]);
		return current.requestId === pending.requestId && current.state === 'cancelled';
	}, 10_000);
}

export async function transactionCommand(page: Page, tab: ISmokeContext, command: 'Begin' | 'Commit' | 'Rollback', expected = command === 'Begin' ? 'active' : 'idle'): Promise<ISmokeContext> {
	await runCommand(page, `Nyala: ${command} Transaction`);
	const context = await until(`transaction state ${expected}`, async () =>
		(await api<ISmokeContext[]>(page, 'contexts')).find(c => c.queryId === tab.queryId && c.transactionState === expected), 15_000);
	if (expected === 'active') {
		check(context.transactionId && context.profileId === tab.profileId && context.canExecute, 'Transaction has no valid owner');
		await page.locator('.nyala-query-transaction[data-state="active"]').first().waitFor({ state: 'visible', timeout: 5_000 });
	} else {
		check(!context.transactionId, 'An ended transaction is still attached');
	}
	return context;
}

// Both network suites use disposable loopback fixtures and identical login, leakage and shutdown checks.
// Only the login fields receive fixture credentials. Keep them out of reports and diagnostic output.
export function networkSmoke(driver: 'PostgreSQL' | 'MySQL', entry: string) {
	const mysql = driver === 'MySQL';
	const kind = mysql ? 'mysql' : 'pg';
	const { values } = parseArgs({ options: {
		transactions: { type: 'boolean' }, history: { type: 'boolean' },
		fixture: { type: 'string' }, app: { type: 'string' }, port: { type: 'string' }, evidence: { type: 'string' }
	} });
	check(values.fixture, `Supply --fixture <directory created by ${kind}-fixture.sh>`);
	check(!process.env['DEBUG'] && !process.env['PWDEBUG'], 'Disable debug tracing before running a password smoke');
	const installed = values.app ? packagedSmokeApp(values.app) : undefined;
	const fixture = resolve(values.fixture);
	const read = (name: string) => readFileSync(join(fixture, name), 'utf8').trim();
	check(read(`.nyala-${kind}-fixture`) === (mysql ? 'nyala-mysql84-fixture-v1' : 'nyala-pg17-fixture-v1'), 'Expected a Nyala test cluster');
	const dbPort = read('port');
	check(/^\d+$/.test(dbPort) && Number(dbPort) > 1024 && Number(dbPort) < 65536 && !['3306', '5432'].includes(dbPort), 'Invalid fixture port');
	if (mysql) {
		check(lstatSync(join(fixture, 'mysql.sock')).isSocket() && read('server.pid') === read('mysql.sock.lock'), 'Expected a running MySQL fixture');
	} else {
		check(read('cluster/postmaster.pid').split('\n')[3] === dbPort, 'Expected a running PostgreSQL fixture');
	}
	const port = Number(values.port ?? (mysql ? '9362' : '9361'));
	check(Number.isInteger(port) && port > 1024 && port < 65536 && port !== Number(dbPort), 'Invalid CDP port');
	const evidenceDir = resolve(values.evidence ?? join(smokeTempRoot(), `nyala-${kind}-smoke-${Date.now()}`));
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
	const historyLiterals: string[] = [];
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

	let fault: Awaited<ReturnType<typeof startCommitFault>> | undefined;

	async function login(page: Page, suffix: 'a' | 'b', mode: 'wrong' | 'verified' | 'local'): Promise<ISmokeConnection> {
		const before = await api<ISmokeConnection[]>(page, 'connections');
		await runCommand(page, `Nyala: Add ${driver} Connection`);
		const title = (field: string) => page.locator('.quick-input-widget .quick-input-title')
			.filter({ hasText: `${driver}: ${field}` }).waitFor({ state: 'visible', timeout: 10_000 });
		const loginPort = suffix === 'b' && fault ? fault.port : dbPort;
		const database = 'nyala_' + suffix;
		const user = 'nyala_reader_' + suffix;
		const input = page.locator(QUICK_INPUT);
		for (const [field, value] of [['Host', '127.0.0.1'], ['Port', loginPort], ['Database', database], ['User', user]]) {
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
		const label = `${database} @ 127.0.0.1:${loginPort} (${user})`;
		return until(`${driver} ${mode} login`, async () => (await api<ISmokeConnection[]>(page, 'connections')).find(c =>
			c.displayName === label && c.status === (mode === 'local' ? 'connected' : 'error') &&
			(mode !== 'verified' || !before.some(previous => previous.profileId === c.profileId))));
	}

	type Exercise = (page: Page, a: ISmokeConnection, b: ISmokeConnection) => Promise<void>;

	async function exerciseFixture(page: Page, exercise: Exercise): Promise<void> {
		const connections = () => api<ISmokeConnection[]>(page, 'connections');
		const contexts = () => api<ISmokeContext[]>(page, 'contexts');
		const { a, b } = await step(`Reject a wrong ${mysql ? 'MySQL' : 'SCRAM'} password and correct the same profile`, async () => {
			const failed = await login(page, 'a', 'wrong');
			await expand(page, failed.displayName);
			const row = await connectionRow(page, 'Connection failed');
			check(/authenticat|password/i.test(await row.textContent() ?? ''), 'Expected an authentication error');
			const a = await login(page, 'a', 'local');
			check(a.profileId === failed.profileId && (await connections()).length === 1, 'Retry duplicated the profile');
			return { a, b: await login(page, 'b', 'local') };
		});
		await exercise(page, a, b);
		if (fault) {
			await exerciseTransactions(page, a, b, fault);
		}
		await step(`Reject a ${mysql ? 'private CA' : 'self-signed server'} with verify-full and keep both local sessions`, async () => {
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
		if (values.history) {
			await exerciseHistory(page, a, b);
		}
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

	async function exerciseHistory(page: Page, a: ISmokeConnection, b: ISmokeConnection): Promise<void> {
		const input = page.locator(QUICK_INPUT);
		const dialog = page.locator('.monaco-dialog-box');
		const confirm = async (button: RegExp) => {
			await dialog.locator('.monaco-button').filter({ hasText: button }).click({ timeout: 5_000 });
			await dialog.waitFor({ state: 'hidden', timeout: 5_000 });
		};
		const openHistory = async (mode: 'Off' | 'Redacted SQL') => {
			await runCommand(page, 'Nyala: Query History');
			await page.locator('.quick-input-widget .quick-input-title').filter({ hasText: 'Query History · ' + mode }).waitFor({ timeout: 5_000 });
		};
		const expectEmpty = async (mode: 'Off' | 'Redacted SQL', message: string) => {
			await openHistory(mode);
			await until('empty history', async () => isDeepStrictEqual(await texts(page, ROW_LABEL), [message]), 5_000);
			await page.keyboard.press('Escape');
			await input.waitFor({ state: 'hidden', timeout: 5_000 });
		};
		const probes = [
			{ connection: a, suffix: 'a', title: /^source_marker$/ },
			{ connection: b, suffix: 'b', title: /^Query 1$/ }
		];
		const requests = async () => (await api<ISmokeExecution[]>(page, 'executions')).map(e => e.requestId);
		const before = await step('Confirm history starts off and opt into redacted SQL for both profiles', async () => {
			await expectEmpty('Off', 'Query history is off');
			await runCommand(page, 'Nyala: Query History Privacy');
			await pick(page, 'Redacted SQL');
			await confirm(/^Save Redacted SQL$/);
			await expectEmpty('Redacted SQL', 'No queries recorded');
			const contexts = await api<ISmokeContext[]>(page, 'contexts');
			for (const { connection, suffix, title } of probes) {
				const tab = contexts.find(c => c.profileId === connection.profileId && c.canExecute);
				check(tab, 'Missing original query tab for history');
				await page.locator('.part.editor .tab .label-name').filter({ hasText: title }).click();
				const alias = `history_${suffix}_label`;
				// Synthetic literals only. Never submit a fixture credential as SQL.
				const literal = randomBytes(24).toString('hex');
				historyLiterals.push(literal);
				try {
					await execute(page, tab, `SELECT label AS ${alias}, '${literal}' AS sample FROM source_marker;`);
					await expectResult(page, alias, suffix.toUpperCase());
					check((await texts(page, '.nyala-results-cell'))[1] === literal, 'Missing synthetic literal in the result');
				} finally {
					await replaceEditorText(page, 'SELECT label FROM source_marker;');
				}
			}
			return requests();
		});
		await step('Filter redacted SQL by database and inspect both entries without replay', async () => {
			for (const { connection, suffix } of probes) {
				await openHistory('Redacted SQL');
				await until('two history entries', async () => (await texts(page, ROW_LABEL)).length === 2, 5_000);
				await input.fill('nyala_reader_' + suffix);
				const label = `${driver} · ${connection.displayName}`;
				await until('only the matching profile', async () => isDeepStrictEqual(await texts(page, ROW_LABEL), [label]), 5_000);
				const checkEntry = (text: string) => {
					check(text.includes(label) && text.includes('Completed'), 'Incorrect history profile or state');
					check(text.includes(`history_${suffix}_label, ? AS sample`), 'Incorrect redacted SQL for this profile');
					check(!text.includes(suffix === 'a' ? 'history_b_label' : 'history_a_label'), 'History mixed two databases');
					check(!historyLiterals.some(value => text.includes(value)), 'History exposed a SQL literal');
				};
				checkEntry((await texts(page, QUICK_INPUT_ROW))[0]);
				await pick(page, label);
				await dialog.filter({ hasText: 'Query Details' }).waitFor({ timeout: 5_000 });
				const detail = await dialog.textContent() ?? '';
				checkEntry(detail);
				check(/\b[a-f0-9]{40}\b/.test(detail), 'Missing SQL fingerprint in query details');
				await confirm(/^Close$/);
			}
			check(isDeepStrictEqual(await requests(), before), 'Opening history replayed SQL');
		});
		await step('Clear history for both profiles and retain the chosen privacy mode', async () => {
			await runCommand(page, 'Nyala: Clear Query History');
			await confirm(/^Clear History$/);
			await expectEmpty('Redacted SQL', 'No queries recorded');
			check(isDeepStrictEqual(await requests(), before), 'Clearing history replayed SQL');
		});
	}

	async function exerciseTransactions(page: Page, a: ISmokeConnection, b: ISmokeConnection, fault: Awaited<ReturnType<typeof startCommitFault>>): Promise<void> {
		const contexts = () => api<ISmokeContext[]>(page, 'contexts');
		const connections = () => api<ISmokeConnection[]>(page, 'connections');
		const tab = (await contexts()).find(c => c.profileId === b.profileId && c.canExecute);
		check(tab, 'Expected the original tab on B');
		const marker = async () => {
			await execute(page, tab, 'SELECT label FROM source_marker;');
			await expectResult(page, 'label', 'B');
		};
		await step('Bind a transaction to one tab, block a sibling on B and leave A independent', async () => {
			await pickTreeAction(page, b.displayName, 'New Query');
			const sibling = await until('a second tab on B', async () => (await contexts()).find(c => c.profileId === b.profileId && c.queryId !== tab.queryId && c.canExecute));
			const owner = await transactionCommand(page, sibling, 'Begin');
			const rows = await contexts();
			check(rows.some(c => c.queryId === tab.queryId && c.transactionState === 'blocked' && !c.canExecute && !c.transactionId), 'B is not reserved for its owner');
			check(rows.some(c => c.profileId === a.profileId && c.canExecute), 'A was blocked by B');
			await transactionCommand(page, sibling, 'Rollback');
			const next = await transactionCommand(page, sibling, 'Begin');
			check(next.transactionId !== owner.transactionId, 'Transaction id was reused');
			await focusEditor(page);
			await page.keyboard.press(`${modifier}+w`);
			await until('owner close releases B', async () => {
				const remaining = await contexts();
				return remaining.length === 2 && remaining.some(c => c.queryId === tab.queryId && c.transactionState === 'idle' && c.canExecute);
			});
			await page.locator('.part.editor .tab .label-name').filter({ hasText: /^Query 1$/ }).click();
		});
		await step('Commit the same transaction after two reads, then explicitly roll back a failed query', async () => {
			const tx = await transactionCommand(page, tab, 'Begin');
			await marker();
			await marker();
			check((await contexts()).some(c => c.queryId === tab.queryId && c.transactionId === tx.transactionId), 'Transaction changed between reads');
			await transactionCommand(page, tab, 'Commit');
			await transactionCommand(page, tab, 'Begin');
			await execute(page, tab, 'SELECT * FROM restricted_marker;', /permission|privilege/i);
			await until('rollback-only on query error', async () => (await contexts()).some(c => c.queryId === tab.queryId && c.transactionState === 'rollback-only' && !c.canExecute));
			await transactionCommand(page, tab, 'Rollback');
			await marker();
		});
		const record = () => api<ISmokeExecution | undefined>(page, 'execution', [tab.queryId]);
		const assertLost = async () => {
			await until('isolated lost B', async () => (await connections()).some(c => c.profileId === b.profileId && c.status === 'lost'));
			check((await connections()).some(c => c.profileId === a.profileId && c.status === 'connected'), 'Failure affected A');
		};
		const reconnect = async (prior: ISmokeExecution | undefined) => {
			await pickTreeAction(page, b.displayName, 'Connect');
			await until('new session for B', async () => (await connections()).some(c => c.profileId === b.profileId && c.status === 'connected'));
			await selectConnection(page, b.displayName);
			await until('original tab rebound with no transaction', async () => (await contexts()).some(c =>
				c.queryId === tab.queryId && c.profileId === b.profileId && c.canExecute && c.transactionState === 'idle' && !c.transactionId));
			const latest = await record();
			check(!latest || latest.requestId === prior?.requestId, 'Last query replayed on reconnect');
			await marker();
		};
		await step('Cancel a transactional read, require rollback and reuse the same connection', async () => {
			await transactionCommand(page, tab, 'Begin');
			await cancelRead(page, tab, mysql);
			await until('rollback-only on cancellation', async () => (await contexts()).some(c => c.queryId === tab.queryId && c.transactionState === 'rollback-only' && !c.canExecute));
			await transactionCommand(page, tab, 'Rollback');
			await marker();
		});
		await step('Lose an open transaction during a read and recover on a fresh session only', async () => {
			await transactionCommand(page, tab, 'Begin');
			await marker();
			const pending = await startLongRead(page, tab, mysql);
			fault.disconnect();
			await assertLost();
			await until('transaction lost', async () => (await contexts()).some(c =>
				c.queryId === tab.queryId && c.transactionState === 'lost' && !c.canExecute && !c.transactionId));
			await reconnect(pending);
		});
		await step('Drop a real COMMIT acknowledgement, display unknown, confirm and rebind without replay', async () => {
			await transactionCommand(page, tab, 'Begin');
			await marker();
			const prior = await record();
			fault.arm();
			const uncertain = await transactionCommand(page, tab, 'Commit', 'unknown');
			check(fault.acknowledged && fault.commits === 1 && !uncertain.canExecute, 'Expected a dropped server COMMIT acknowledgement');
			await page.locator('.nyala-query-transaction[data-state="unknown"]').first().waitFor({ state: 'visible', timeout: 5_000 });
			check(/Commit outcome unknown/i.test((await texts(page, '.nyala-query-status-detail')).join(' ')), 'Missing commit warning');
			await assertLost();
			await runCommand(page, 'Nyala: Acknowledge Transaction Outcome');
			await until('explicit acknowledgement', async () => (await contexts()).some(c => c.queryId === tab.queryId && c.transactionState !== 'unknown' && !c.canExecute));
			await reconnect(prior);
			check(fault.commits === 1, 'The original COMMIT was replayed');
		});
	}

	async function main(exercise: Exercise): Promise<void> {
		check(!await isPortOpen(port), 'The CDP port is occupied');
		const launcher = launch(values.app ?? '', evidenceDir, port, entry);
		let browser: Browser | undefined;
		try {
			const page = await step('Start a hidden workbench with an isolated profile', async () => {
				const connection = await connect(port);
				browser = connection.browser;
				if (installed) {
					checkWorkbench(connection.page.url(), installed.workbench);
				}
				await whenRestored(connection.page);
				return connection.page;
			});
			await exerciseFixture(page, exercise);
			await step('Quit the isolated app', async () => {
				check(await closeWindow(page, launcher), 'Desktop shutdown timed out');
				check(launcher.exitCode === 0 && launcher.signalCode === null, 'Expected a clean desktop shutdown');
			});
		} finally {
			await browser?.close().catch(() => undefined);
			stop(launcher);
			await until('test process exit', async () => launcher.exitCode !== null || launcher.signalCode !== null, 8_000);
		}
	}

	async function scan(): Promise<void> {
		const needles = [...Object.values(credentials), ...historyLiterals].flatMap(text => [Buffer.from(text), Buffer.from(text, 'utf16le')]);
		const files = readdirSync(evidenceDir, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile());
		check(files.some(f => f.name === 'renderer.log'), 'Missing renderer logs');
		for (const file of files) {
			const contents = readFileSync(join(file.parentPath, file.name));
			check(!needles.some(n => contents.includes(n)), 'Test credential or SQL literal leaked to the isolated workbench profile or logs');
		}
	}

	async function run(exercise: Exercise): Promise<void> {
		let failed = false;
		try {
			if (values.transactions) {
				fault = await startCommitFault(mysql, Number(dbPort));
			}
			await main(exercise);
		} catch {
			failed = true;
		} finally {
			fault?.close();
		}
		try {
			await step(values.history ? 'Scan logs and profile files for credentials and SQL literals' : 'Scan logs and profile files for plaintext fixture credentials', scan);
		} catch {
			failed = true;
		}
		const result = failed ? 'FAIL' : 'PASS';
		writeFileSync(join(evidenceDir, 'result.json'), JSON.stringify({
			result, platform: `${process.platform} ${release()} ${process.arch}`, node: process.version, app: values.app ?? 'development',
			commit: installed?.commit ?? spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), steps,
		}, null, 2));
		console.log(`${result}  ${steps.filter(step => step.result === 'PASS').length}/${steps.length} steps, evidence in ${evidenceDir}`);
		process.exitCode = failed ? 1 : 0;
	}

	return { fixture, dbPort, evidenceDir, step, run };
}
