/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


import type { Page } from 'playwright-core';
import {
	api, check, checkExecution, complete, execute, expectResult, explain, modifier, QUICK_INPUT, replaceEditorText, runCommand,
	texts, until, type ISmokeContext, type ISmokeExecution
} from './smoke-sql.ts';

const steps = '.nyala-script-steps [data-status]';

export async function expectSteps(page: Page, statuses: string[]): Promise<void> {
	await until('script ' + statuses.join(', '), async () => {
		const actual = await page.locator(steps).evaluateAll(buttons => buttons.map(button => button.getAttribute('data-status')));
		check(actual.join(',') === statuses.join(','), 'Observed script states: ' + (actual.join(', ') || 'none'));
		return true;
	}, 20_000);
}

export async function checkNetworkScript(page: Page, tab: ISmokeContext): Promise<void> {
	// The final snapshot must contain only one statement, bound to the original connection.
	await replaceEditorText(page, 'SELECT label AS first_marker FROM source_marker; SELECT 73 AS last_marker;');
	await page.keyboard.press(modifier + '+Shift+Enter');
	await expectSteps(page, ['completed', 'completed']);
	await expectResult(page, 'last_marker', '73');
	const current = await api<ISmokeExecution>(page, 'execution', [tab.queryId]);
	check(current.profileId === tab.profileId && /^SELECT 73 AS last_marker;?$/.test(current.sql.trim()), 'Wrong session or batch sent to the driver');
	await page.locator(steps).first().click();
	await expectResult(page, 'first_marker', 'B');
	await replaceEditorText(page, 'SELECT 1; UPDATE source_marker SET label = \'changed\'; SELECT 3;');
	await page.keyboard.press(modifier + '+Shift+Enter');
	await expectSteps(page, ['completed', 'failed', 'skipped']);
	const denied = await api<ISmokeExecution>(page, 'execution', [tab.queryId]);
	check(denied.profileId === tab.profileId && /read.only/i.test(denied.error ?? ''), 'Write not rejected by the runtime');
}

export async function checkNetworkAssistant(page: Page, tab: ISmokeContext): Promise<void> {
	await explain(page, tab, 'SELECT label FROM source_marker WHERE label = \'withheld_literal\';');
	const requests = async () => (await api<ISmokeExecution[]>(page, 'executions')).map(record => record.requestId).sort().join();
	const before = await requests();
	const assistant = page.locator('.nyala-assistant:visible');
	const action = (name: string) => assistant.locator('[data-action="' + name + '"]');
	await runCommand(page, 'Nyala: SQL Assistant');
	await action('tables').click({ timeout: 10_000 });
	const picker = page.locator('.quick-input-widget');
	await picker.locator('.quick-input-list .monaco-list-row').filter({ hasText: 'source_marker' }).locator('.monaco-checkbox').click({ timeout: 10_000 });
	await picker.locator('.quick-input-action .monaco-button').filter({ hasText: /^OK$/ }).click({ timeout: 5_000 });
	await picker.waitFor({ state: 'hidden', timeout: 5_000 });
	await assistant.locator('.names').filter({ hasText: 'source_marker' }).waitFor({ timeout: 5_000 });
	await action('preview').click();
	const evidence = await action('evidence').textContent({ timeout: 10_000 }) ?? '';
	check(/P1/.test(evidence) && /source_marker/.test(evidence) && /label/.test(evidence), 'Expected a static plan and the selected schema');
	check(!/withheld_literal/.test(evidence), 'Plan preview disclosed a literal');
	check(await requests() === before, 'Assistant automatically ran SQL');
	await page.keyboard.press(modifier + '+w');
	await assistant.waitFor({ state: 'hidden', timeout: 8_000 });
}

export async function checkQueryWorkbench(tab: ISmokeContext, step: (name: string, fn: (page: Page) => Promise<string>) => Promise<void>): Promise<void> {
	await step('P7.3 sort cached rows and inspect structured data', async page => {
		const sql = `SELECT id, '{"item":[1,2]}' AS details FROM catalog_rows WHERE id IN (2,10,3) ORDER BY id DESC;`;
		await execute(page, tab, sql);
		await expectResult(page, 'id', '10');
		await page.locator('.nyala-results-column').first().click();
		await expectResult(page, 'id', '2');
		check(await page.locator('.nyala-results-column').first().getAttribute('aria-sort') === 'ascending', 'Sort not reported');
		await page.locator('.nyala-results-cell').nth(1).dblclick();
		const inspector = page.locator('.nyala-grid-inspector');
		await inspector.getByText('Formatted', { exact: true }).click({ timeout: 8_000 });
		check((await inspector.locator('.nyala-grid-inspector-content').innerText()).includes('\n'), 'Expected multi-line JSON');
		await inspector.getByText('Tree', { exact: true }).click();
		await inspector.getByText(/item/).first().waitFor({ timeout: 5_000 });
		await page.keyboard.press('Escape');
		await inspector.waitFor({ state: 'hidden', timeout: 5_000 });
		return 'numeric ordering, formatted JSON, tree and keyboard dismissal';
	});

	await step('P7.4 diagnostics, object navigation and scoped completion', async page => {
		await replaceEditorText(page, 'SELECT FROM catalog_rows');
		await page.locator('.part.editor .squiggly-error').first().waitFor({ timeout: 8_000 });
		await replaceEditorText(page, 'SELECT id FROM catalog_rows');
		await page.keyboard.press('ArrowLeft');
		await page.keyboard.press('F12');
		const title = page.locator('.nyala-object h2').filter({ hasText: 'catalog_rows' });
		await title.waitFor({ timeout: 10_000 });
		await page.keyboard.press(modifier + '+w');
		await title.waitFor({ state: 'hidden', timeout: 10_000 });
		const prefix = 'WITH p AS (SELECT title AS item FROM catalog_rows WHERE id = 1) SELECT p.';
		await complete(page, tab, prefix, ' FROM p;', 'item', prefix + '"item" FROM p;');
		await expectResult(page, 'item', 'row-1');
		return 'invalid SELECT diagnosed, F12 opened the table, CTE output resolved and executed';
	});

	await step('P7.4 SQLite masked native binding', async page => {
		const sql = 'SELECT title AS matched FROM catalog_rows WHERE id = ?;';
		await replaceEditorText(page, sql);
		const read = () => api<ISmokeExecution>(page, 'execution', [tab.queryId]);
		const before = (await read()).requestId;
		await page.keyboard.press(modifier + '+Enter');
		const input = page.locator(QUICK_INPUT + '[type=password]');
		await input.fill('13', { timeout: 8_000 });
		check((await read()).requestId === before, 'Executed before parameter confirmation');
		await page.keyboard.press('Enter');
		await expectResult(page, 'matched', 'row-13');
		checkExecution(await read(), tab, sql);
		return 'editor still contains a placeholder and SQLite returned row 13';
	});

	await step('P7.5 read-only queue and error policies', async page => {
		const script = 'SELECT 101 AS first_value;\nSELECT FROM catalog_rows;\nSELECT 303 AS last_value;';
		await replaceEditorText(page, script);
		await page.keyboard.press(modifier + '+Shift+Enter');
		await expectSteps(page, ['completed', 'failed', 'skipped']);
		await page.locator(steps).first().click();
		await expectResult(page, 'first_value', '101');
		await replaceEditorText(page, script);
		await runCommand(page, 'Nyala: Execute Script and Continue on Error');
		await expectSteps(page, ['completed', 'failed', 'completed']);
		await expectResult(page, 'last_value', '303');
		await page.locator('.nyala-script-controls').getByText(/Execution Log/).click();
		await page.locator('.quick-input-widget .monaco-list-row').filter({ hasText: /1 .*Completed.*ms/i }).first().click({ timeout: 8_000 });
		await expectResult(page, 'first_value', '101');
		return 'stop on error, continue on error, elapsed time and earlier result from the log';
	});

	await step('P7.5 selection boundary and cancellation', async page => {
		await replaceEditorText(page, 'SELECT 1 AS outside;\nSELECT 2 AS inside; SELECT 3 AS done;');
		await page.keyboard.press(process.platform === 'darwin' ? 'Meta+Shift+ArrowLeft' : 'Shift+Home');
		await runCommand(page, 'Nyala: Execute Selected Script');
		await expectSteps(page, ['completed', 'completed']);
		await expectResult(page, 'done', '3');
		await replaceEditorText(page, 'WITH RECURSIVE t(i) AS (VALUES(0) UNION ALL SELECT i + 1 FROM t WHERE i < 999999999) SELECT sum(i) FROM t; SELECT 9;');
		await page.keyboard.press(modifier + '+Shift+Enter');
		await expectSteps(page, ['running', 'pending']);
		await page.getByText('Cancel Script', { exact: true }).first().click({ timeout: 8_000 });
		await expectSteps(page, ['cancelled', 'skipped']);
		await execute(page, tab, 'SELECT 77 AS after_cancel;');
		await expectResult(page, 'after_cancel', '77');
		check(!(await texts(page, steps)).length, 'Old script remained visible');
		// This tab belongs to the disposable profile. Close it without saving synthetic SQL.
		await page.keyboard.press(modifier + '+w');
		await page.locator('.monaco-dialog-box .monaco-button').filter({ hasText: /^Don.t Save$/ }).click({ timeout: 15_000 });
		await until('edited tab closed', async () => !(await api<ISmokeContext[]>(page, 'contexts')).some(context => context.queryId === tab.queryId));
		return 'two selected statements, skipped queued work on cancel, connection reusable';
	});
}
