/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../../base/common/async.js';
import { VSBuffer } from '../../../../../base/common/buffer.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { isObject } from '../../../../../base/common/types.js';
import { generateUuid, isUUID } from '../../../../../base/common/uuid.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { NyalaExecuteMode } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeRequest.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { isNyalaPreviewQuery } from '../../connections/common/nyalaCatalog.js';
import { PROFILE_ID_PATTERN } from '../../connections/common/nyalaConnectionService.js';
import { historySql, isHistorySql } from './nyalaHistorySql.js';
import { INyalaExecutionRecord, isTerminalState } from './nyalaQueryExecution.js';
import { NyalaSqlDialect } from './nyalaSqlStatements.js';

export const NYALA_QUERY_HISTORY_MODE_SETTING = 'nyala.query.historyMode';
export type NyalaHistoryMode = 'off' | 'metadata' | 'redacted';

export interface INyalaHistoryEntry {
	readonly id: string;
	readonly profileId: string;
	readonly driver: NyalaSqlDialect;
	readonly startedAt: number;
	readonly elapsedMs?: number;
	readonly state: 'running' | 'interrupted' | 'completed' | 'failed' | 'cancelled' | 'unknown';
	readonly mode: NyalaExecuteMode;
	readonly text?: string;
	readonly fingerprint?: string;
	readonly favorite: boolean;
}

export const INyalaQueryHistoryService = createDecorator<INyalaQueryHistoryService>('nyalaQueryHistoryService');

export interface INyalaQueryHistoryService {
	readonly _serviceBrand: undefined;
	readonly mode: NyalaHistoryMode;
	readonly entries: readonly INyalaHistoryEntry[];
	readonly onDidChange: Event<void>;
	record(record: INyalaExecutionRecord): void;
	toggleFavorite(id: string): void;
	remove(id: string): void;
	clear(): void;
}

const storageKey = 'nyala.query.history.v1';
const scope = StorageScope.WORKSPACE;
const maxEntries = 500;
const maxBytes = 1024 * 1024;
const day = 24 * 60 * 60 * 1000;
const lifetime = 30 * day;

function withoutSql(entry: INyalaHistoryEntry): INyalaHistoryEntry {
	const { text, fingerprint, ...metadata } = entry;
	return metadata;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return isObject(value);
}

// Reconstruct known fields, never copy a stored object or a runtime snapshot wholesale.
function parseEntry(value: unknown, mode: NyalaHistoryMode, startup: boolean): INyalaHistoryEntry | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const { id, profileId, driver, startedAt, elapsedMs, state, mode: operation, favorite, text, fingerprint } = value;
	if (typeof id !== 'string' || !isUUID(id) || typeof profileId !== 'string' || !PROFILE_ID_PATTERN.test(profileId) ||
		(driver !== 'sqlite' && driver !== 'postgresql' && driver !== 'mysql') ||
		typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt) ||
		(elapsedMs !== undefined && (typeof elapsedMs !== 'number' || !Number.isSafeInteger(elapsedMs) || elapsedMs < 0)) ||
		(state !== 'running' && state !== 'interrupted' && state !== 'completed' && state !== 'failed' && state !== 'cancelled' && state !== 'unknown') ||
		(operation !== 'statement' && operation !== 'selection' && operation !== 'script' && operation !== 'explain') || typeof favorite !== 'boolean') {
		return undefined;
	}
	let sql;
	if (mode === 'redacted' && (text !== undefined || fingerprint !== undefined)) {
		if (typeof text !== 'string' || typeof fingerprint !== 'string' || !isHistorySql(text, fingerprint)) {
			return undefined;
		}
		sql = { text, fingerprint };
	}
	return { id, profileId, driver, startedAt, elapsedMs, state: startup && state === 'running' ? 'interrupted' : state, mode: operation, favorite, ...sql };
}

function readEntries(raw: string, mode: NyalaHistoryMode, startup: boolean): INyalaHistoryEntry[] {
	if (raw.length > maxBytes || VSBuffer.byteLength(raw) > maxBytes) {
		return [];
	}
	try {
		const data: unknown = JSON.parse(raw);
		if (isRecord(data) && data.schemaVersion === 1 && Array.isArray(data.entries) && data.entries.length <= maxEntries) {
			const seen = new Set<string>();
			const entries: INyalaHistoryEntry[] = [];
			for (const value of data.entries) {
				const entry = parseEntry(value, mode, startup);
				if (entry && !seen.has(entry.id)) {
					entries.push(entry);
					seen.add(entry.id);
				}
			}
			return entries;
		}
	} catch {
		// The data might itself contain sensitive information. Never print it.
	}
	return [];
}

interface ITrackedRun {
	readonly id: string;
	readonly sqlGeneration: number | undefined;
	inserted: boolean;
}

export class NyalaQueryHistoryService extends Disposable implements INyalaQueryHistoryService {
	declare readonly _serviceBrand: undefined;
	private readonly changed = this._register(new Emitter<void>());
	readonly onDidChange = this.changed.event;
	private readonly expiry = this._register(new RunOnceScheduler(() => this.save(), day));
	private rows: INyalaHistoryEntry[] = [];
	private currentMode: NyalaHistoryMode;
	private sqlGeneration = 0;
	private runs = new WeakMap<INyalaExecutionRecord, ITrackedRun>();
	private readonly seen = new WeakSet<INyalaExecutionRecord>();

	constructor(
		@IStorageService private readonly storage: IStorageService,
		@IConfigurationService private readonly configuration: IConfigurationService,
	) {
		super();
		this.currentMode = this.readMode();
		this.restore(true);
		this._register(configuration.onDidChangeConfiguration(event => {
			if (event.affectsConfiguration(NYALA_QUERY_HISTORY_MODE_SETTING)) {
				this.changeMode();
			}
		}));
		this._register(storage.onDidChangeValue(scope, storageKey, this._store)(event => {
			if (event.external) {
				this.restore(false);
			}
		}));
	}

	get mode(): NyalaHistoryMode { return this.currentMode; }
	get entries(): readonly INyalaHistoryEntry[] { return this.rows; }

	private readMode(): NyalaHistoryMode {
		// Only an explicit local user choice can grant permission to record.
		const mode = this.configuration.inspect<string>(NYALA_QUERY_HISTORY_MODE_SETTING).userLocalValue;
		return mode === 'redacted' || mode === 'metadata' ? mode : 'off';
	}

	private changeMode(): void {
		const mode = this.readMode();
		if (mode === this.currentMode) {
			return;
		}
		this.currentMode = mode;
		this.sqlGeneration++;
		if (mode === 'off') {
			this.clear();
		} else if (mode === 'metadata') {
			this.rows = this.rows.map(withoutSql);
			this.save();
		} else {
			this.changed.fire();
		}
	}

	private restore(startup: boolean): void {
		const raw = this.storage.get(storageKey, scope);
		this.rows = raw && this.mode !== 'off' ? readEntries(raw, this.mode, startup) : [];
		if (!raw || this.mode === 'off') {
			this.runs = new WeakMap();
		}
		this.save();
	}

	/** The queued event precedes the first await. Only accepted work or an uncertain
	 * outcome becomes visible. Metadata refreshes and result paging are not new runs. */
	record(record: INyalaExecutionRecord): void {
		const { snapshot, state } = record;
		if (isNyalaPreviewQuery(snapshot.queryId)) {
			return;
		}
		if (!this.seen.has(record)) {
			this.seen.add(record);
			if (this.mode !== 'off' && state === 'queued' && !record.executionId && !record.abandoned && PROFILE_ID_PATTERN.test(snapshot.profileId)) {
				this.runs.set(record, { id: generateUuid(), inserted: false, sqlGeneration: this.mode === 'redacted' ? this.sqlGeneration : undefined });
			}
			return;
		}
		const run = this.runs.get(record);
		if (!run) {
			return;
		}
		if (record.notSent || isTerminalState(state)) {
			this.runs.delete(record);
		}
		if (record.notSent || (!record.executionId && state !== 'unknown')) {
			return;
		}
		const status = state === 'completed' || state === 'cancelled' || state === 'failed' || state === 'unknown' ? state : 'running';
		if (run.inserted) {
			if (status !== 'running') {
				this.update(run.id, entry => ({ ...entry, state: status, elapsedMs: record.elapsedMs }));
			}
			return;
		}
		const driver = snapshot.driver ?? 'sqlite';
		const sql = run.sqlGeneration === this.sqlGeneration ? historySql(snapshot.sql, driver) : undefined;
		run.inserted = true;
		this.rows.unshift({
			id: run.id, profileId: snapshot.profileId, driver, startedAt: snapshot.startedAt,
			elapsedMs: record.elapsedMs, state: status, mode: snapshot.mode, favorite: false, ...sql,
		});
		this.save();
	}

	private update(id: string, change: (entry: INyalaHistoryEntry) => INyalaHistoryEntry | undefined): void {
		const index = this.rows.findIndex(entry => entry.id === id);
		if (index < 0) {
			return;
		}
		const next = change(this.rows[index]);
		if (next) {
			this.rows[index] = next;
		} else {
			this.rows.splice(index, 1);
		}
		this.save();
	}

	toggleFavorite(id: string): void {
		this.update(id, entry => ({ ...entry, favorite: !entry.favorite }));
	}

	remove(id: string): void {
		this.update(id, () => undefined);
	}

	clear(): void {
		this.runs = new WeakMap();
		this.rows = [];
		this.save();
	}

	private save(): void {
		this.expiry.cancel();
		const now = Date.now();
		this.rows = this.rows.filter(row => row.startedAt > now - lifetime && row.startedAt <= now)
			.sort((a, b) => b.startedAt - a.startedAt).slice(0, maxEntries);
		// Bound the complete serialized value, including delimiters and multi-byte text.
		const encode = () => JSON.stringify({ schemaVersion: 1, entries: this.rows });
		let raw = encode();
		let bytes = VSBuffer.byteLength(raw);
		if (bytes > maxBytes) {
			while (bytes > maxBytes && this.rows.length) {
				bytes -= VSBuffer.byteLength(JSON.stringify(this.rows.pop())) + 1;
			}
			raw = encode();
		}
		if (this.rows.length) {
			if (this.storage.get(storageKey, scope) !== raw) {
				this.storage.store(storageKey, raw, scope, StorageTarget.MACHINE);
			}
			this.expiry.schedule(Math.min(day, this.rows[this.rows.length - 1].startedAt + lifetime - now));
		} else {
			this.storage.remove(storageKey, scope);
		}
		this.changed.fire();
	}
}
