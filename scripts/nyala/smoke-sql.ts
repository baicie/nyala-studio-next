/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Shared Playwright driver for the native SQL smoke suites. The caller owns its
// isolated profile, evidence policy and process lifetime.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, openSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';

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

export function launch(app: string, evidenceDir: string, port: number, entry: string, showWindow = false): ChildProcess {
	const electronArgs = [
		// Code OSS only honors hidden windows for test entry points. Keep the workbench alive for the external driver.
		...(showWindow ? [] : ['--hidden-window', `--extensionTestsPath=${entry}`, '--disable-extension=vscode.vscode-api-tests']),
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
