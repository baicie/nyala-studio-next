/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ConfigurationTarget } from '../../../../../platform/configuration/common/configuration.js';
import { TestConfigurationService } from '../../../../../platform/configuration/test/common/testConfigurationService.js';
import { InMemoryStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { INyalaExecutionRecord } from '../../query/common/nyalaQueryExecution.js';
import { NYALA_QUERY_HISTORY_MODE_SETTING, NyalaQueryHistoryService } from '../../query/common/nyalaQueryHistory.js';

const setting = NYALA_QUERY_HISTORY_MODE_SETTING;
const key = 'nyala.query.history.v1';
const scope = StorageScope.WORKSPACE;

suite('Nyala – private query history', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	let config: TestConfigurationService;
	let storage: InMemoryStorageService;
	let history: NyalaQueryHistoryService;

	function reopen(): void {
		history?.dispose();
		history = store.add(new NyalaQueryHistoryService(storage, config));
	}

	setup(() => {
		config = new TestConfigurationService();
		store.add(config.onDidChangeConfigurationEmitter);
		storage = store.add(new InMemoryStorageService());
		reopen();
	});

	async function setMode(mode: string): Promise<void> {
		await config.setUserConfiguration(setting, mode);
		config.onDidChangeConfigurationEmitter.fire({
			source: ConfigurationTarget.USER_LOCAL, affectedKeys: new Set([setting]), change: { keys: [setting], overrides: [] },
			affectsConfiguration: section => section === setting,
		});
	}

	function queue(sql = `SELECT email FROM customers WHERE name = 'private-name'`, startedAt = Date.now()): INyalaExecutionRecord {
		const record: INyalaExecutionRecord = {
			snapshot: { driver: 'sqlite', sql, queryId: 'private-tab', mode: 'statement', profileId: 'p_' + generateUuid(), profileName: 'private-alias', sessionId: 'private-session', sessionGeneration: 4, runtimeGeneration: 1, transactionId: 'private-transaction', readOnly: true, startedAt },
			requestId: 'private-request', executionId: undefined, resultIds: [], state: 'queued', stateEpoch: 0, sequence: 0, abandoned: false,
		};
		history.record(record);
		return record;
	}

	function update(record: INyalaExecutionRecord, state: INyalaExecutionRecord['state']): void {
		record.executionId = 'private-execution';
		record.state = state;
		record.sequence++;
		record.elapsedMs = 7;
		record.resultIds.push('private-result');
		history.record(record);
	}

	test('starts off, ignores unknown settings and never backfills work on opt-in', async () => {
		assert.strictEqual(history.mode, 'off');
		const older = queue();
		await setMode('unsafe');
		update(queue(), 'completed');
		assert.strictEqual(storage.get(key, scope), undefined);
		await setMode('redacted');
		update(older, 'completed');
		assert.deepStrictEqual(history.entries, []);
	});

	test('keeps one entry per accepted execution, scoped to the local workspace', async () => {
		await setMode('redacted');
		const first = queue();
		assert.strictEqual(storage.get(key, scope), undefined);
		update(first, 'running');
		const id = history.entries[0].id;
		history.toggleFavorite(id);
		update(first, 'streaming');
		const second = queue();
		update(second, 'failed');
		update(first, 'completed');
		update(first, 'completed');
		assert.deepStrictEqual(history.entries.map(e => e.state), ['failed', 'completed']);
		assert.strictEqual(history.entries[1].profileId, first.snapshot.profileId);
		assert.strictEqual(history.entries[1].elapsedMs, 7);
		assert.ok(history.entries[1].favorite);
		assert.ok(history.entries[1].text?.includes('customers'));
		assert.ok(history.entries[1].fingerprint);
		assert.ok(!storage.get(key, scope)?.includes('private-'));
		assert.ok(storage.keys(scope, StorageTarget.MACHINE).includes(key));
		assert.strictEqual(storage.get(key, StorageScope.PROFILE), undefined);
		reopen();
		assert.strictEqual(history.entries[1].id, id);
		assert.ok(history.entries[1].favorite && history.entries[1].text);
		history.remove(id);
		reopen();
		assert.strictEqual(history.entries.length, 1);
	});

	test('metadata hides all SQL and an upgrade cannot add text for pending work', async () => {
		await setMode('metadata');
		const first = queue();
		update(queue(), 'cancelled');
		await setMode('redacted');
		update(first, 'completed');
		assert.ok(history.entries.every(entry => entry.text === undefined && entry.fingerprint === undefined));
		assert.ok(!storage.get(key, scope)?.includes('customers'));
		update(queue(), 'completed');
		assert.ok(history.entries[0].text);
		const pending = queue();
		await setMode('metadata');
		await setMode('redacted');
		update(pending, 'completed');
		reopen();
		assert.strictEqual(history.entries.length, 4);
		assert.ok(!storage.get(key, scope)?.includes('customers'));
		assert.ok(history.entries.every(entry => !entry.text && !entry.fingerprint));
	});

	test('clearing, deleting and disabling prevent late events from restoring history', async () => {
		await setMode('redacted');
		const first = queue();
		update(first, 'running');
		history.remove(history.entries[0].id);
		update(first, 'completed');
		assert.strictEqual(storage.get(key, scope), undefined);
		const second = queue();
		const third = queue();
		update(second, 'running');
		history.toggleFavorite(history.entries[0].id);
		history.clear();
		update(second, 'cancelled');
		update(third, 'completed');
		assert.strictEqual(storage.get(key, scope), undefined);
		assert.strictEqual(history.mode, 'redacted');
		const fourth = queue();
		update(fourth, 'running');
		await setMode('off');
		await setMode('redacted');
		update(fourth, 'unknown');
		reopen();
		assert.strictEqual(storage.get(key, scope), undefined);
		assert.deepStrictEqual(history.entries, []);
	});

	test('distinguishes interrupted reads from unknown replies, skips rejected requests', async () => {
		await setMode('metadata');
		const denied = queue();
		denied.state = 'failed';
		denied.notSent = true;
		history.record(denied);
		const unknown = queue();
		unknown.state = 'unknown';
		history.record(unknown);
		update(queue(), 'running');
		reopen();
		assert.deepStrictEqual(history.entries.map(e => e.state), ['interrupted', 'unknown']);
	});

	test('restores only a valid bounded version, discards unexpected fields and unverifiable SQL', async () => {
		await setMode('redacted');
		update(queue(), 'completed');
		const good = history.entries[0];
		history.dispose();
		storage.store(key, {
			schemaVersion: 1, entries: [
				{ ...good, id: generateUuid(), text: `SELECT 'private-secret'` },
				{ ...good, id: generateUuid(), profileId: 'private-endpoint' },
				{ ...good, id: generateUuid(), startedAt: Date.now() - 31 * 86400000 },
				{ ...good, unexpected: 'private-data' }, good
			]
		}, scope, StorageTarget.MACHINE);
		reopen();
		assert.strictEqual(history.entries.length, 1);
		assert.ok(!storage.get(key, scope)?.includes('private-'));
		for (const corrupt of ['{', 'null', '{"schemaVersion":2,"entries":[]}', 'x'.repeat(1024 * 1024 + 1)]) {
			history.dispose();
			storage.store(key, corrupt, scope, StorageTarget.MACHINE);
			reopen();
			assert.deepStrictEqual(history.entries, []);
			assert.strictEqual(storage.get(key, scope), undefined);
		}
	});

	test('external removal invalidates accepted and not-yet-accepted records', async () => {
		await setMode('redacted');
		const started = queue();
		const pending = queue();
		update(started, 'running');
		storage.remove(key, scope, true);
		assert.deepStrictEqual(history.entries, []);
		update(started, 'completed');
		update(pending, 'completed');
		assert.strictEqual(storage.get(key, scope), undefined);
	});

	test('evicts the oldest entries when large previews fill the byte budget before the count limit', async () => {
		await setMode('redacted');
		const sql = 'SELECT ' + Array(38).fill('x'.repeat(48)).join(', ');
		update(queue(sql, Date.now() - 1000), 'completed');
		const seed = history.entries[0];
		assert.ok(seed.text && seed.text.length > 1800);
		const count = Math.floor((1024 * 1024 - 64) / (VSBuffer.byteLength(JSON.stringify(seed)) + 1));
		assert.ok(count < 500);
		history.dispose();
		const entries = Array.from({ length: count }, () => ({ ...seed, id: generateUuid() }));
		storage.store(key, { schemaVersion: 1, entries }, scope, StorageTarget.MACHINE);
		reopen();
		assert.strictEqual(history.entries.length, count);
		update(queue(sql), 'completed');
		update(queue(sql), 'completed');
		assert.ok(history.entries.length <= count + 1 && !history.entries.some(e => e.id === entries.at(-1)?.id));
		assert.ok(VSBuffer.byteLength(storage.get(key, scope)!) <= 1024 * 1024);
	});

	test('retention applies to favorites, enforces count and UTF-8 budgets', async () => {
		await setMode('metadata');
		update(queue(), 'completed');
		const oldest = history.entries[0].id;
		history.toggleFavorite(oldest);
		for (let i = 0; i < 500; i++) {
			update(queue(), 'completed');
		}
		assert.strictEqual(history.entries.length, 500);
		assert.ok(!history.entries.some(e => e.id === oldest));
		assert.ok(VSBuffer.byteLength(storage.get(key, scope)!) <= 1024 * 1024);
	});
});
