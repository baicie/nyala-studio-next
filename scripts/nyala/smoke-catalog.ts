/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


/** Installed-app checks for connections and session-bound object pages. No clipboard access. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Page } from 'playwright-core';
import {
	api, check, checkExecution, connectionRow, executeCurrent, expand, expectResult, focusEditor, modifier, pick, pickTreeAction, replaceEditorText,
	QUICK_INPUT, ROW_LABEL, runCommand, texts, TREE_ROW, until, type ISmokeConnection, type ISmokeContext, type ISmokeExecution
} from './smoke-sql.ts';

const OBJECT = '.part.editor .nyala-object:visible';
const COLUMNS = OBJECT + ' .nyala-object-structure td';
const CELLS = OBJECT + ' .nyala-results-cell';
const TABLE = 'catalog_rows';

type Step = (name: string, run: (page: Page) => Promise<string>) => Promise<void>;

/** Only extend the disposable SQLite test fixture, before the workbench has seen its path. */
function prepareCatalog(path: string): void {
	const db = new DatabaseSync(path);
	try {
		db.exec(`
			CREATE UNIQUE INDEX source_key ON source_marker(label);
			CREATE TABLE catalog_rows(
				id INTEGER PRIMARY KEY CHECK (id > 0),
				marker TEXT NOT NULL DEFAULT 'A' REFERENCES source_marker(label),
				title TEXT NOT NULL,
				note TEXT DEFAULT 'pending'
			);
			CREATE UNIQUE INDEX catalog_by_title ON catalog_rows(title);
			CREATE TABLE "literal%_name"(value TEXT);
			CREATE VIEW catalog_view AS SELECT title FROM catalog_rows WHERE id = 105;
			WITH RECURSIVE seq(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM seq WHERE id < 105)
			INSERT INTO catalog_rows(id, title) SELECT id, 'row-' || id FROM seq;
		`);
	} finally {
		db.close();
	}
}

async function submit(page: Page, label: string, action: string, value: string): Promise<void> {
	await pickTreeAction(page, label, action);
	const box = page.locator(QUICK_INPUT);
	await box.fill(value, { timeout: 8_000 });
	await page.keyboard.press('Enter');
	await box.waitFor({ state: 'hidden', timeout: 8_000 });
}

async function openObject(page: Page, name: string): Promise<void> {
	await (await connectionRow(page, name)).locator('.label-name').dblclick();
	await page.locator(OBJECT + ' h2').filter({ hasText: name }).waitFor({ timeout: 10_000 });
	await page.locator(COLUMNS).first().waitFor({ timeout: 15_000 });
}

async function closeObject(page: Page): Promise<void> {
	const title = await page.locator(OBJECT + ' h2').innerText();
	await page.keyboard.press(modifier + '+w');
	await page.locator(OBJECT + ' h2').filter({ hasText: title }).waitFor({ state: 'hidden', timeout: 10_000 });
}

async function section(page: Page, name: string): Promise<void> {
	await page.locator(OBJECT).getByRole('radio', { name, exact: true }).click({ timeout: 8_000 });
}

async function inspectObject(page: Page, name: string, network: boolean): Promise<void> {
	const columns = await texts(page, COLUMNS);
	check(columns.includes('Primary Key'), 'Missing primary key attribute');
	const statistics = await page.locator(OBJECT + ' .nyala-object-statistics').innerText();
	check(statistics.includes('bytes') && statistics.includes(network ? '2 columns' : '105 rows'), 'Unexpected object statistics: ' + statistics);
	if (network) {
		check(columns.includes('shared_id') && columns.some(value => value.includes('7')) && columns.includes('Stable id'), 'Missing default value or column comment');
		check((await texts(page, OBJECT + ' .nyala-object-hint')).includes('Catalog fixture'), 'Missing table comment');
	} else {
		check(['id', 'marker', 'title', '\'A\''].every(value => columns.includes(value)), 'SQLite columns or default changed');
	}
	await section(page, 'Keys and Indexes');
	const keys = await texts(page, COLUMNS);
	check(keys.includes('Primary Key') && keys.includes('Foreign Key'), 'Missing primary or foreign key');
	check(await page.locator(OBJECT + ' table[aria-label="Indexes"] tbody tr').count() > 0, 'Missing index details');
	if (network) {
		check(keys.includes('Check'), 'Missing check constraint');
	} else {
		check(keys.includes('catalog_by_title'), 'Missing unique SQLite index');
	}
	await section(page, 'DDL');
	const ddl = await page.locator(OBJECT + ' .nyala-object-ddl').innerText();
	check(/create\s+table/i.test(ddl) && ddl.includes(name), 'Missing table definition');
	const source = await texts(page, OBJECT + ' .nyala-object-hint');
	check(source.some(value => value.includes(network ? 'Reconstructed' : 'Original definition')), 'Missing definition provenance');
}

async function checkPage(page: Page, from: number, to: number, marker: string): Promise<void> {
	await until('preview rows ' + from + ' to ' + to, async () => {
		const status = await texts(page, OBJECT + ' .nyala-object-page');
		const cells = await texts(page, CELLS);
		return status[0] === 'Rows ' + from + '\u2013' + to && cells[0] === String(from) && cells[1] === marker;
	}, 15_000);
	check(!(await api<ISmokeExecution[]>(page, 'executions')).some(entry => entry.queryId.startsWith('nyala-preview:')), 'Preview leaked an execution');
}

/** Run in the fixture database's open Tables group before generating a query. */
export async function checkNetworkObject(page: Page, marker: 'A' | 'B' = 'A'): Promise<void> {
	await openObject(page, 'completion_probe');
	await inspectObject(page, 'completion_probe', true);
	await section(page, 'Data');
	await checkPage(page, 1, 1, marker);
	await closeObject(page);
}

/** Public fixture values only. Assert that the execution snapshot preserves the placeholders. */
export async function checkNetworkParameters(page: Page, tab: ISmokeContext, driver: 'postgresql' | 'mysql'): Promise<void> {
	const sql = driver === 'postgresql'
		? 'SELECT only_b_marker AS bound_marker FROM public.completion_probe WHERE shared_id = $1 AND only_b_marker = $2;'
		: 'SELECT only_b_marker AS bound_marker FROM `nyala_b`.`completion_probe` WHERE shared_id = ? AND only_b_marker = ?;';
	const readExecution = () => api<ISmokeExecution | undefined>(page, 'execution', [tab.queryId]);
	const before = (await readExecution())?.requestId;
	await replaceEditorText(page, sql);
	await page.keyboard.press(modifier + '+Enter');
	const box = page.locator(QUICK_INPUT + '[type=password]');
	for (const [index, value] of ['1', 'text:B'].entries()) {
		await until('masked parameter ' + (index + 1), async () =>
			await box.isVisible() && (await texts(page, '.quick-input-widget .quick-input-title')).some(text => text.includes('Parameter ' + (index + 1) + ' of 2')), 10_000);
		check((await readExecution())?.requestId === before, 'Execution began before parameter entry was complete');
		await box.fill(value);
		await page.keyboard.press('Enter');
	}
	const execution = await until('terminal prepared query', async () => {
		const record = await readExecution();
		return record && record.requestId !== before && ['completed', 'failed', 'cancelled', 'unknown'].includes(record.state) && record;
	}, 20_000);
	checkExecution(execution, tab, sql);
	await expectResult(page, 'bound_marker', 'B');
}

export async function checkCatalog(database: string, addConnection: (page: Page, path: string) => Promise<void>, step: Step): Promise<ISmokeContext> {
	const original = basename(database);
	const group = 'Reports';
	const name = 'Catalog demo';
	const copy = 'Catalog copy';
	let profileId = '';
	prepareCatalog(database);
	await step('P7.1 rename, group and duplicate a live profile', async page => {
		await addConnection(page, database);
		const profiles = () => api<ISmokeConnection[]>(page, 'connections');
		profileId = (await profiles())[0].profileId;
		await submit(page, original, 'Rename Connection...', name);
		await submit(page, name, 'Move to Group...', group);
		await expand(page, group);
		await submit(page, name, 'Duplicate Connection...', copy);
		await connectionRow(page, copy);
		const duplicate = (await profiles()).find(entry => entry.displayName === copy);
		check(duplicate && duplicate.status === 'disconnected' && duplicate.profileId !== profileId, 'Duplicate inherited its original session');
		await submit(page, name, 'Move to Group...', '');
		await submit(page, name, 'Rename Connection...', original);
		await connectionRow(page, original);
		const restored = (await profiles()).find(entry => entry.profileId === profileId);
		check(restored?.displayName === original && restored.status === 'connected', 'Renaming or grouping replaced the live profile');
		return 'same profile after rename and group move, separate disconnected copy';
	});
	await step('P7.1 literal filtering, constraints, indexes and favorites', async page => {
		await expand(page, original);
		await expand(page, 'Tables');
		await connectionRow(page, TABLE);
		const labels = async () => (await texts(page, TREE_ROW + ' .label-name')).map(value => value.trim());
		await submit(page, 'Tables', 'Filter Objects...', '%_');
		await until('only the literal match', async () => {
			const rows = await labels();
			return rows.includes('literal%_name') && !rows.includes(TABLE) && !rows.includes('source_marker');
		});
		await submit(page, 'Tables', 'Filter Objects...', '');
		await expand(page, TABLE);
		await expand(page, 'Keys and Constraints');
		await expand(page, 'Table Indexes');
		await connectionRow(page, 'catalog_by_title');
		await expand(page, TABLE, false);
		await pickTreeAction(page, TABLE, 'Add to Favorites');
		await expand(page, 'Favorites');
		await until('both copies of the table', async () => (await labels()).filter(value => value === TABLE).length === 2);
		await pickTreeAction(page, TABLE, 'Remove from Favorites');
		await until('only the original table', async () => !(await labels()).includes('Favorites') && (await labels()).includes(TABLE));
		await pickTreeAction(page, TABLE, 'Refresh');
		await connectionRow(page, TABLE);
		return 'literal %_ match, key and index rows, bookmark added and removed, catalog refreshed';
	});
	await step('P9 design a table, inspect generated DDL and decline authorization', async page => {
		await pickTreeAction(page, 'Tables', 'Create Table...');
		const designer = page.locator('.part.editor .nyala-schema:visible');
		await designer.locator('input[name=table]').fill('review_only', { timeout: 10_000 });
		await designer.locator('input[name=columnName]').fill('id');
		await designer.locator('input[name=primaryKey]').check();
		await designer.locator('.nyala-schema-preview').click();
		const sql = await designer.locator('.nyala-schema-sql').innerText({ timeout: 10_000 });
		check(sql.includes('CREATE TABLE "main"."review_only"') && sql.includes('PRIMARY KEY ("id")'), 'Unexpected DDL preview: ' + sql);
		const apply = designer.locator('.nyala-schema-apply');
		check(await apply.isDisabled(), 'Schema change did not require acknowledgement');
		await designer.locator('input[name=acknowledge]').check();
		await apply.click();
		await pick(page, 'Stay read-only');
		await designer.locator('.nyala-schema-preview').waitFor({ timeout: 8_000 });
		await page.keyboard.press(modifier + '+w');
		await page.locator('.monaco-dialog-box').getByRole('button', { name: 'Discard Drafts' }).click({ timeout: 8_000 });
		await designer.waitFor({ state: 'hidden', timeout: 8_000 });
		const db = new DatabaseSync(database, { readOnly: true });
		try {
			check(!db.prepare('SELECT 1 FROM sqlite_master WHERE name = \'review_only\'').get(), 'Review or discard modified the schema');
		} finally {
			db.close();
		}
		return 'table and key preview, explicit acknowledgement, read-only choice and discard left the schema unchanged';
	});
	await step('P7.2 object structure, original DDL and primary-key paging', async page => {
		await openObject(page, TABLE);
		await inspectObject(page, TABLE, false);
		await section(page, 'Data');
		await checkPage(page, 1, 100, 'A');
		const root = page.locator(OBJECT);
		await root.getByRole('button', { name: 'Next', exact: true }).click();
		await checkPage(page, 101, 105, 'A');
		await until('last row of preview', async () => (await texts(page, CELLS)).includes('row-105'));
		check(await root.getByRole('button', { name: 'Next', exact: true }).isDisabled(), 'Next enabled after the last page');
		await root.getByRole('button', { name: 'Previous', exact: true }).click();
		await checkPage(page, 1, 100, 'A');
		await root.getByRole('button', { name: 'Refresh Structure', exact: true }).click();
		await page.locator(COLUMNS).first().waitFor();
		return '105 rows, pages 1 to 100 and 101 to 105, back navigation, refreshed structure';
	});
	await step('P8.4 and P8.5 edit and preview a batch without granting writes', async page => {
		await section(page, 'Data');
		await checkPage(page, 1, 100, 'A');
		const object = page.locator(OBJECT);
		await object.locator('.nyala-object-edit').click();
		const rows = object.locator('.nyala-edit-grid tbody tr');
		const value = object.locator('.nyala-edit-value');
		await rows.first().locator('td[data-column="title"]').click();
		await value.fill('don\'t inline');
		await rows.first().locator('td[data-column="note"]').click();
		await object.locator('.nyala-edit-null').click();
		await rows.nth(1).locator('td[data-column="title"]').click();
		await object.locator('.nyala-edit-delete').click();
		await object.locator('.nyala-edit-add').click();
		await value.fill('106');
		await rows.last().locator('td[data-column="title"]').click();
		await value.fill('new title');
		await object.locator('.nyala-edit-preview').click();
		const changes = object.locator('.nyala-edit-changes');
		const preview = await changes.innerText({ timeout: 8_000 });
		const sql = (await changes.locator('td.nyala-object-ddl').allTextContents()).join(' ');
		check(['row-1', 'pending', 'NULL', 'don\'t inline', 'new title'].every(text => preview.includes(text)), 'Missing before/after or NULL');
		check(['UPDATE', 'DELETE', 'INSERT', 'WHERE', '?'].every(text => sql.includes(text)) && !sql.includes('inline') && !sql.includes('new title'), 'Expected three bound DML operations');
		await object.locator('.nyala-edit-apply').click();
		await pick(page, 'Stay read-only');
		await object.locator('.nyala-edit-discard').click({ timeout: 8_000 });
		await page.locator('.monaco-dialog-box').getByRole('button', { name: 'Discard Draft' }).click({ timeout: 8_000 });
		await checkPage(page, 1, 100, 'A');
		const db = new DatabaseSync(database, { readOnly: true });
		try {
			check(db.prepare('SELECT count(*) AS n FROM catalog_rows WHERE title = \'row-\' || id AND note = \'pending\'').get()?.n === 105, 'Preview or cancellation changed the fixture');
		} finally {
			db.close();
		}
		return 'UPDATE, DELETE, INSERT with placeholders, explicit NULL, before/after, read-only default, discard preserved all 105 rows';
	});
	await step('P10 import CSV into a local draft and decline authorization', async page => {
		const file = join(dirname(database), 'incoming.csv');
		writeFileSync(file, 'title,id,note\r\n"spring, garden",106,""\r\nsecond,107,\r\n', { flag: 'wx' });
		const object = page.locator(OBJECT);
		await object.locator('.nyala-object-import').click();
		const input = page.locator(QUICK_INPUT);
		await input.fill(file, { timeout: 10_000 });
		await until('local CSV in file picker', async () => await input.inputValue() === file && (await texts(page, ROW_LABEL)).includes(basename(file)));
		await input.press('Enter');
		await object.locator('.nyala-import-stage').click({ timeout: 10_000 });
		await object.locator('.nyala-edit-preview').click();
		const changes = object.locator('.nyala-edit-changes');
		const preview = await changes.innerText({ timeout: 8_000 });
		const sql = await changes.locator('td.nyala-object-ddl').allTextContents();
		check(sql.length === 2 && sql.every(line => line.includes('INSERT') && line.includes('?') && !line.includes('garden')), 'Expected two bound inserts');
		check(['spring, garden', '107', 'NULL', '""', 'DEFAULT'].every(text => preview.includes(text)), 'Missing CSV mapping or value states');
		await object.locator('.nyala-edit-apply').click();
		await pick(page, 'Stay read-only');
		await object.locator('.nyala-edit-discard').click({ timeout: 8_000 });
		await page.locator('.monaco-dialog-box').getByRole('button', { name: 'Discard Draft' }).click({ timeout: 8_000 });
		await checkPage(page, 1, 100, 'A');
		const db = new DatabaseSync(database, { readOnly: true });
		try {
			check(db.prepare('SELECT count(*) AS n FROM catalog_rows').get()?.n === 105, 'Declined import changed the fixture');
		} finally {
			db.close();
		}
		return 'two mapped inserts, empty text, NULL, default, read-only cancellation and unchanged database';
	});
	await step('P10 export the complete table beyond the visible page', async page => {
		const object = page.locator(OBJECT);
		const directory = dirname(database);
		const marker = 'existing.json';
		writeFileSync(join(directory, marker), '[]', { flag: 'wx' });
		const file = join(directory, 'all-rows.json');
		await object.locator('.nyala-object-export').click();
		await pick(page, 'JSON');
		const input = page.locator(QUICK_INPUT);
		await until('table export filename', async () => (await input.inputValue({ timeout: 800 })).endsWith('nyala-table.json'), 10_000);
		await input.fill(file);
		await until('table export directory', async () => await input.inputValue() === file && (await texts(page, ROW_LABEL)).includes(marker));
		await input.press('Enter');
		await until('complete table export', async () => existsSync(file), 15_000);
		const result = JSON.parse(readFileSync(file, 'utf8'));
		check(result.rows.length === 105 && result.columns.length === 4 && result.rows.some((row: { value?: string }[]) => row[2].value === 'row-105'), 'Export omitted a row outside the current page');
		await checkPage(page, 1, 100, 'A');
		return 'all 105 rows and four columns exported to typed JSON without replacing the preview';
	});
	await step('P11 filter and sort the whole table across pages', async page => {
		const object = page.locator(OBJECT);
		await object.locator('.nyala-object-filter').click();
		const panel = object.locator('.nyala-filter');
		await panel.locator('.nyala-filter-add-condition').click();
		const condition = panel.locator('.nyala-filter-condition');
		await condition.locator('select[name=column]').selectOption('0');
		await condition.locator('select[name=operator]').selectOption('ge');
		await condition.locator('input[name=value]').fill('3');
		await panel.locator('.nyala-filter-add-sort').click();
		const sort = panel.locator('.nyala-filter-sort');
		await sort.locator('select[name=column]').selectOption('0');
		await sort.locator('select[name=direction]').selectOption('desc');
		await panel.locator('.nyala-filter-apply').click();
		await until('sorted first page starts at 105', async () => (await texts(page, CELLS))[0] === '105');
		check(await object.locator('.nyala-object-edit').isDisabled() && await object.locator('.nyala-object-import').isDisabled(), 'Editing must remain unavailable in filtered data');
		await object.getByRole('button', { name: 'Next', exact: true }).click();
		await until('sorted second page ends at 3', async () => {
			const cells = await texts(page, CELLS);
			return cells[0] === '5' && cells.includes('row-3') && !cells.includes('row-2');
		});
		await object.getByRole('button', { name: 'Reload Page', exact: true }).click();
		await until('filtered page reloaded', async () => (await texts(page, OBJECT + ' .nyala-object-page'))[0] === 'Rows 101\u2013103' && (await texts(page, CELLS))[0] === '5');
		return 'descending order over 103 matches, page two reloaded, edit and import disabled';
	});
	await step('P12 count and navigate the filtered table', async page => {
		const object = page.locator(OBJECT);
		const total = object.locator('.nyala-object-total');
		const batch = async (from: number, to: number) => {
			await until('filtered rows ' + from + ' to ' + to, async () =>
				(await texts(page, OBJECT + ' .nyala-object-page'))[0] === 'Rows ' + from + '\u2013' + to &&
				(await texts(page, CELLS))[0] === String(106 - from));
			check(await total.textContent() === 'Matching rows: 103', 'Filtered count changed during navigation');
		};
		check(await total.textContent() === 'Rows not counted', 'Reload must invalidate the row count');
		await object.locator('.nyala-object-count').click();
		await until('exact filtered count', async () => await total.textContent() === 'Matching rows: 103');
		const size = object.locator('.nyala-object-size');
		await size.selectOption('25');
		await batch(101, 103);
		const row = object.locator('.nyala-object-row');
		await row.fill('52');
		await row.press('Enter');
		await batch(52, 76);
		await object.locator('.nyala-object-first').click();
		await batch(1, 25);
		await object.locator('.nyala-object-last').click();
		await batch(101, 103);
		check(await object.locator('.nyala-object-edit').isDisabled() && await object.locator('.nyala-object-import').isDisabled(), 'Navigation unlocked filtered writes');
		await size.selectOption('100');
		await batch(101, 103);
		return 'counted 103 matches, resized to 25, jumped to row 52, verified last and first batches in descending order';
	});
	await step('P11 export every match and clear the table filters', async page => {
		const object = page.locator(OBJECT);
		const file = join(dirname(database), 'matches.json');
		await object.locator('.nyala-object-export').click();
		await pick(page, 'All Matching Rows');
		await pick(page, 'JSON');
		const input = page.locator(QUICK_INPUT);
		await until('matching export filename', async () => (await input.inputValue({ timeout: 800 })).endsWith('nyala-table.json'));
		await input.fill(file);
		await until('matching export directory', async () => await input.inputValue() === file && (await texts(page, ROW_LABEL)).includes('existing.json'));
		await input.press('Enter');
		await until('matching export complete', async () => existsSync(file));
		const result = JSON.parse(readFileSync(file, 'utf8'));
		check(result.rows.length === 103 && result.rows.every((row: { value?: string }[], i: number) => row[2].value === 'row-' + (105 - i)), 'Expected all matches in descending order');
		await object.locator('.nyala-object-filter-clear').click();
		await checkPage(page, 1, 100, 'A');
		check(await object.locator('.nyala-object-edit').isEnabled() && await object.locator('.nyala-object-import').isEnabled(), 'Clearing must restore editing');
		return 'typed JSON contains rows 105 through 3, clearing restored the original first page and controls';
	});
	await step('P12 count the full table and reject invalid positions', async page => {
		const object = page.locator(OBJECT);
		const total = object.locator('.nyala-object-total');
		check(await total.textContent() === 'Rows not counted', 'Clearing filters retained a stale count');
		await object.locator('.nyala-object-count').click();
		await until('full table count', async () => await total.textContent() === 'Total rows: 105');
		await object.locator('.nyala-object-row').fill('106');
		await object.locator('.nyala-object-go').click();
		await until('out-of-range row', async () => (await texts(page, OBJECT + ' .nyala-object-page'))[0] === 'Invalid row number.');
		check((await texts(page, CELLS))[0] === '1', 'Invalid jump changed the displayed rows');
		await object.locator('.nyala-object-last').click();
		await checkPage(page, 101, 105, 'A');
		await object.getByRole('button', { name: 'Reload Page', exact: true }).click();
		await until('reload cleared old count', async () => await total.textContent() === 'Rows not counted');
		await checkPage(page, 101, 105, 'A');
		return 'counted 105 rows, rejected row 106, moved to the last batch and reloaded without a stale count';
	});
	await step('P7.1 search opens an independent view page', async page => {
		await runCommand(page, 'Nyala: Find Database Object');
		const input = page.locator(QUICK_INPUT);
		await until('database object picker', async () => (await input.getAttribute('placeholder', { timeout: 800 }))?.includes('table'));
		await input.fill('log_vie');
		await until('one filtered view', async () => (await texts(page, ROW_LABEL)).join('|') === 'catalog_view');
		await pick(page, 'catalog_view');
		await page.locator(OBJECT + ' h2').filter({ hasText: 'catalog_view' }).waitFor({ timeout: 10_000 });
		await section(page, 'Data');
		await until('the expected view row', async () => (await texts(page, CELLS))[0] === 'row-105');
		await page.locator(OBJECT + ' .nyala-object-count').click();
		await until('view count', async () => (await texts(page, OBJECT + ' .nyala-object-total'))[0] === 'Total rows: 1');
		await closeObject(page);
		await page.locator(OBJECT + ' h2').filter({ hasText: TABLE }).waitFor({ timeout: 10_000 });
		await closeObject(page);
		return 'view found by substring, selected in its own tab and closed back to the table';
	});
	let bound: ISmokeContext | undefined;
	await step('P7.1 generate COUNT and execute only on request', async page => {
		await pickTreeAction(page, TABLE, 'Generate COUNT');
		bound = await until('a query bound to the original fixture', async () =>
			(await api<ISmokeContext[]>(page, 'contexts')).find(entry => entry.profileId === profileId && entry.canExecute));
		check(!(await api<ISmokeExecution[]>(page, 'executions')).length, 'Generated SQL executed automatically');
		await focusEditor(page);
		await executeCurrent(page, bound, 'SELECT COUNT(*) FROM "catalog_rows";');
		await until('the row count', async () => (await texts(page, '.nyala-results-cell'))[0] === '105');
		return 'manual execution returned 105 on the original connection';
	});
	check(bound, 'Missing SQL editor after generating COUNT');
	await step('P8.1 SQL tab defaults to read-only', async page => {
		await runCommand(page, 'Nyala: Begin Write Transaction');
		await pick(page, 'Stay read-only');
		await until('read-only query context', async () => (await api<ISmokeContext[]>(page, 'contexts')).some(context =>
			context.profileId === profileId && context.canExecute && !context.transactionId));
		return 'declining write access preserved the current read-only session';
	});
	return bound;
}
