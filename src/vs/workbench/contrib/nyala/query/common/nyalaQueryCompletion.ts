/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellation } from '../../../../../base/common/async.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { hasKey } from '../../../../../base/common/types.js';
import { LRUCache } from '../../../../../base/common/map.js';
import { Position } from '../../../../../editor/common/core/position.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { CompletionContext, CompletionItem, CompletionItemKind, CompletionItemProvider, CompletionList } from '../../../../../editor/common/languages.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { localize } from '../../../../../nls.js';
import { INyalaCatalog, INyalaConnectionHandle, INyalaConnectionService, supportsDriver } from '../../connections/common/nyalaConnectionService.js';
import { NyalaQueryContext } from './nyalaQueryContext.js';
import { INyalaQueryDocumentService } from './nyalaQueryDocumentService.js';
import { NYALA_QUERY_LANGUAGE_ID, queryIdOf } from './nyalaQueryResource.js';
import { nyalaSqlCompletion } from './nyalaSqlCompletion.js';

const keywords = [
	'SELECT', 'DISTINCT', 'FROM', 'AS', 'JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'ON', 'USING',
	'WHERE', 'AND', 'OR', 'NOT', 'NULL', 'IS NULL', 'IS NOT NULL', 'BETWEEN', 'IN', 'LIKE', 'EXISTS',
	'GROUP BY', 'HAVING', 'ORDER BY', 'ASC', 'DESC', 'LIMIT', 'OFFSET', 'WITH', 'UNION', 'UNION ALL',
	'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX'
];

// Keep the work on a keystroke bounded. No catalog walks or metadata cursor drains.
const maxSqlLength = 128 * 1024;
const maxSources = 4;
const maxColumns = 1000;
const maxPages = 3;

interface IMetadataItem {
	readonly name: string;
	readonly kind: CompletionItemKind;
	readonly detail: string;
}

type MetadataRequest =
	| { readonly schema?: string; readonly cursor?: string }
	| { readonly schema: string; readonly name: string };

interface IMetadataPage {
	readonly items: readonly IMetadataItem[];
	readonly next?: string;
}

interface IMetadataCache {
	readonly catalog: INyalaCatalog;
	readonly entries: LRUCache<string, Promise<IMetadataPage>>;
}

/** A query document, never the current tree selection or active editor, determines the session. */
export class NyalaQueryCompletionProvider implements CompletionItemProvider {
	readonly _debugDisplayName = 'Nyala SQL';
	readonly triggerCharacters = ['.'];

	// Each reconnect creates a new handle. Refresh replaces just that session's catalog.
	private readonly caches = new WeakMap<INyalaConnectionHandle, IMetadataCache>();

	constructor(
		private readonly documents: Pick<INyalaQueryDocumentService, 'peek'>,
		private readonly connections: INyalaConnectionService,
	) { }

	private session(context: NyalaQueryContext): { handle: INyalaConnectionHandle; defaultSchema: string } | undefined {
		const binding = context.binding;
		if (!binding?.driver || binding.driver === 'sqlite' || context.transaction || !context.isBindingCurrent(this.connections.runtimeState) || !supportsDriver(this.connections, binding.driver)) {
			return undefined;
		}
		const row = this.connections.connections.find(row => row.profile.profileId === binding.profileId);
		const handle = row?.handle;
		if (row?.status !== 'connected' || row.profile.target.driver !== binding.driver || !handle ||
			handle.profileId !== binding.profileId || handle.sessionId !== binding.sessionId ||
			handle.sessionGeneration !== binding.sessionGeneration || handle.runtimeGeneration !== binding.runtimeGeneration) {
			return undefined;
		}
		// MySQL uses the actual connection database. Only PostgreSQL defaults to public.
		const target = row.profile.target;
		return { handle, defaultSchema: target.driver === 'mysql' ? target.database : context.defaultSchema ?? 'public' };
	}

	private metadata(handle: INyalaConnectionHandle, catalog: INyalaCatalog, request: MetadataRequest): Promise<IMetadataPage> {
		let cache = this.caches.get(handle);
		if (cache?.catalog !== catalog) {
			cache = { catalog, entries: new LRUCache(24) };
			this.caches.set(handle, cache);
		}
		const entries = cache.entries;
		const key = JSON.stringify(request);
		const previous = entries.get(key);
		if (previous) {
			return previous;
		}
		const pending = this.readMetadata(handle, catalog, request).catch(() => {
			// A metadata failure is not a permanent empty catalog. Allow the next request to retry.
			if (entries.peek(key) === pending) {
				entries.delete(key);
			}
			return { items: [] };
		});
		entries.set(key, pending);
		return pending;
	}

	private async readMetadata(handle: INyalaConnectionHandle, catalog: INyalaCatalog, request: MetadataRequest): Promise<IMetadataPage> {
		if (hasKey(request, { name: true })) {
			const { columns } = await this.connections.describe(handle, request);
			const items = columns.slice(0, maxColumns).map(column => ({ name: column.name, kind: CompletionItemKind.Field, detail: column.nativeType }));
			return { items };
		}
		const { schema, cursor } = request;
		const schemaItem = (name: string) => ({ name, kind: CompletionItemKind.Module, detail: localize('nyala.completion.schema', "Schema") });
		if (schema === undefined && !cursor) {
			return { items: (catalog.schemas ?? []).map(schemaItem), next: catalog.schemaCursor };
		}
		const page = await this.connections.listObjects(handle, schema === undefined ? ['schema'] : ['table', 'view'], cursor, schema);
		const next = page.hasMore && page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : undefined;
		if (schema === undefined) {
			return { items: page.objects.filter(item => item.kind === 'schema').map(item => schemaItem(item.name)), next };
		}
		const items = page.objects.filter(object => object.schema === schema && (object.kind === 'table' || object.kind === 'view')).map(object => ({
			name: object.name,
			kind: object.kind === 'table' ? CompletionItemKind.Struct : CompletionItemKind.Interface,
			detail: object.kind === 'table' ? localize('nyala.completion.table', "Table in {0}", schema) : localize('nyala.completion.view', "View in {0}", schema),
		}));
		return { items, next };
	}

	async provideCompletionItems(model: ITextModel, position: Position, _context: CompletionContext, token: CancellationToken): Promise<CompletionList | undefined> {
		const id = queryIdOf(model.uri);
		if (!id) {
			return undefined;
		}
		const document = this.documents.peek(id);
		if (!document || document.isDisposed || model.isDisposed() || token.isCancellationRequested || model.getLanguageId() !== NYALA_QUERY_LANGUAGE_ID ||
			document.getModel() !== model || document.context.isDisposed || model.getValueLength() > maxSqlLength) {
			return undefined;
		}
		const context = document.context;
		const binding = context.binding;
		const sql = nyalaSqlCompletion(model.getValue(), model.getOffsetAt(position), binding?.driver);
		if (!sql) {
			return undefined;
		}
		const range = Range.fromPositions(model.getPositionAt(sql.start), model.getPositionAt(sql.end));
		const suggestions: CompletionItem[] = [];
		const session = this.session(context);
		const catalog = session && this.connections.catalog(session.handle.profileId);
		if (!sql.qualifier && (!sql.relations || !catalog)) {
			for (const word of keywords) {
				suggestions.push({ label: word, kind: CompletionItemKind.Keyword, insertText: word, range, sortText: '2' + word });
			}
		}
		if (!session || !catalog) {
			return { suggestions };
		}

		const { handle, defaultSchema } = session;
		const mysql = binding?.driver === 'mysql';
		const delimiter = mysql ? '`' : '"';
		const quote = (name: string) => delimiter + name.replaceAll(delimiter, delimiter + delimiter) + delimiter;
		const version = model.getVersionId();
		const current = () => !token.isCancellationRequested && !model.isDisposed() && model.getVersionId() === version &&
			!document.isDisposed && this.documents.peek(id) === document && !context.isDisposed && context.binding === binding &&
			this.session(context)?.handle === handle && this.connections.catalog(handle.profileId) === catalog;
		if (sql.relations) {
			const typed = model.getValueInRange(Range.fromPositions(range.getStartPosition(), position)).toLowerCase();
			let incomplete = false;
			for (const schema of sql.qualifier ? [sql.qualifier] : [undefined, defaultSchema]) {
				const prefix = !sql.qualifier && schema ? quote(schema) + '.' : '';
				let cursor: string | undefined;
				for (let i = 0; i < maxPages; i++) {
					const page = await raceCancellation(this.metadata(handle, catalog, { schema, cursor }), token);
					if (!page || !current()) {
						return undefined;
					}
					// Monaco re-requests incomplete lists as the user types. Only seek a
					// later page when the typed prefix has not matched the current page.
					incomplete ||= !!page.next;
					if (typed && page.next && i + 1 < maxPages && !page.items.some(item => item.name.toLowerCase().startsWith(typed))) {
						cursor = page.next;
						continue;
					}
					for (const item of page.items) {
						const detail = mysql && schema === undefined ? localize('nyala.completion.database', "Database") : item.detail;
						suggestions.push({ label: item.name, kind: item.kind, detail, insertText: prefix + quote(item.name), range, sortText: (schema ? '0' : '1') + item.name });
					}
					break;
				}
			}
			return { suggestions, incomplete };
		} else {
			let remaining = maxColumns;
			const sources = sql.database ? sql.sources.filter(source => (source.schema ?? defaultSchema) === sql.database) : sql.sources;
			for (const source of sources.slice(0, maxSources)) {
				const fields = await raceCancellation(this.metadata(handle, catalog, { schema: source.schema ?? defaultSchema, name: source.name }), token);
				if (!fields || !current()) {
					return undefined;
				}
				const prefix = !sql.qualifier && sql.sources.length > 1 ? quote(source.alias) + '.' : '';
				for (const field of fields.items.slice(0, remaining)) {
					suggestions.push({
						label: field.name, kind: field.kind, detail: source.alias + ' · ' + field.detail,
						insertText: prefix + quote(field.name), range, sortText: '0' + field.name,
					});
					remaining--;
				}
				if (!remaining) {
					break;
				}
			}
		}
		return { suggestions };
	}
}
