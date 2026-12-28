/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellation } from '../../../../../base/common/async.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { MarkdownString } from '../../../../../base/common/htmlContent.js';
import { hasKey } from '../../../../../base/common/types.js';
import { LRUCache } from '../../../../../base/common/map.js';
import { Position } from '../../../../../editor/common/core/position.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { CompletionContext, CompletionItem, CompletionItemInsertTextRule, CompletionItemKind, CompletionItemProvider, CompletionList, Hover, HoverProvider } from '../../../../../editor/common/languages.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { localize } from '../../../../../nls.js';
import { INyalaObjectLocation, quoteIdentifier } from '../../connections/common/nyalaCatalog.js';
import { INyalaCatalog, INyalaConnectionHandle, INyalaConnectionService, supportsDriver } from '../../connections/common/nyalaConnectionService.js';
import { NyalaQueryContext } from './nyalaQueryContext.js';
import { INyalaQueryDocumentService } from './nyalaQueryDocumentService.js';
import { NYALA_QUERY_LANGUAGE_ID, queryIdOf } from './nyalaQueryResource.js';
import { nyalaLanguageLimit } from './nyalaSqlTokens.js';
import { INyalaCompletionSource, nyalaSqlCompletion, sqlIdentifierKey } from './nyalaSqlCompletion.js';

const keywords = [
	'SELECT', 'DISTINCT', 'FROM', 'AS', 'JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'ON', 'USING',
	'WHERE', 'AND', 'OR', 'NOT', 'NULL', 'IS NULL', 'IS NOT NULL', 'BETWEEN', 'IN', 'LIKE', 'EXISTS',
	'GROUP BY', 'HAVING', 'ORDER BY', 'ASC', 'DESC', 'LIMIT', 'OFFSET', 'WITH', 'UNION', 'UNION ALL',
	'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX'
];

// Keep the work on a keystroke bounded. No catalog walks or metadata cursor drains.
const maxSources = 4;
const maxColumns = 1000;
const maxPages = 3;

const snippets = [
	{ label: 'sel', detail: localize('nyala.snippet.select', "Select rows"), insertText: 'SELECT ${1:*}\nFROM ${2:table_name}\nWHERE ${3:condition}\nLIMIT ${4:100};$0' },
	{ label: 'join', detail: localize('nyala.snippet.join', "Join two sources"), insertText: 'JOIN ${1:table_name} ${2:b} ON ${3:a}.${4:id} = ${2}.${5:id}$0' },
	{ label: 'cte', detail: localize('nyala.snippet.cte', "Common table expression"), insertText: 'WITH ${1:source} AS (\n\tSELECT ${2:*} FROM ${3:table_name}\n)\nSELECT * FROM ${1};$0' },
	{ label: 'agg', detail: localize('nyala.snippet.aggregate', "Group and count"), insertText: 'SELECT ${1:category}, COUNT(*) AS ${2:total}\nFROM ${3:table_name}\nGROUP BY ${1}\nORDER BY ${2} DESC;$0' },
];

interface IMetadataItem {
	readonly name: string;
	readonly kind: CompletionItemKind;
	readonly detail: string;
	readonly nullable?: boolean;
	readonly primaryKey?: boolean;
}

type MetadataRequest =
	| { readonly schema?: string; readonly cursor?: string; readonly objects: boolean }
	| { readonly schema?: string; readonly name: string };

interface IMetadataPage {
	readonly items: readonly IMetadataItem[];
	readonly next?: string;
}

interface IMetadataCache {
	readonly catalog: INyalaCatalog;
	readonly entries: LRUCache<string, Promise<IMetadataPage>>;
}

/** A query document, never the current tree selection or active editor, determines the session. */
export class NyalaQueryCompletionProvider implements CompletionItemProvider, HoverProvider {
	readonly _debugDisplayName = 'Nyala SQL';
	readonly triggerCharacters = ['.'];

	// Each reconnect creates a new handle. Refresh replaces just that session's catalog.
	private readonly caches = new WeakMap<INyalaConnectionHandle, IMetadataCache>();

	constructor(
		private readonly documents: Pick<INyalaQueryDocumentService, 'peek'>,
		private readonly connections: INyalaConnectionService,
	) { }

	private session(context: NyalaQueryContext): { handle: INyalaConnectionHandle; defaultSchema: string | undefined } | undefined {
		const binding = context.binding;
		if (!binding?.driver || context.transaction || !context.isBindingCurrent(this.connections.runtimeState) || !supportsDriver(this.connections, binding.driver)) {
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
		return { handle, defaultSchema: target.driver === 'sqlite' ? undefined : target.driver === 'mysql' ? target.database : context.defaultSchema ?? 'public' };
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
			const items = columns.slice(0, maxColumns).map(column => ({ name: column.name, kind: CompletionItemKind.Field, detail: column.nativeType, nullable: column.nullable, primaryKey: column.primaryKey }));
			return { items };
		}
		const { schema, cursor, objects } = request;
		const schemaItem = (name: string) => ({ name, kind: CompletionItemKind.Module, detail: localize('nyala.completion.schema', "Schema") });
		if (!objects && !cursor) {
			return { items: (catalog.schemas ?? []).map(schemaItem), next: catalog.schemaCursor };
		}
		if (objects && !schema && !cursor && !catalog.partial) {
			return {
				items: [
					...catalog.tables.map(name => ({ name, kind: CompletionItemKind.Struct, detail: localize('nyala.completion.localTable', "Table") })),
					...catalog.views.map(name => ({ name, kind: CompletionItemKind.Interface, detail: localize('nyala.completion.localView', "View") })),
				]
			};
		}
		const page = await this.connections.listObjects(handle, objects ? ['table', 'view'] : ['schema'], cursor, schema);
		const next = page.hasMore && page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : undefined;
		if (!objects) {
			return { items: page.objects.filter(item => item.kind === 'schema').map(item => schemaItem(item.name)), next };
		}
		const items = page.objects.filter(object => (object.schema === schema || (!schema && object.schema === 'main')) && (object.kind === 'table' || object.kind === 'view')).map(object => ({
			name: object.name,
			kind: object.kind === 'table' ? CompletionItemKind.Struct : CompletionItemKind.Interface,
			detail: object.kind === 'table' ? localize('nyala.completion.table', "Table in {0}", schema ?? 'main') : localize('nyala.completion.view', "View in {0}", schema ?? 'main'),
		}));
		return { items, next };
	}

	private request(model: ITextModel, position: Position, token: CancellationToken, inspect: boolean) {
		const id = queryIdOf(model.uri);
		const document = id ? this.documents.peek(id) : undefined;
		if (!id || !document || document.isDisposed || model.isDisposed() || token.isCancellationRequested ||
			model.getLanguageId() !== NYALA_QUERY_LANGUAGE_ID || document.getModel() !== model ||
			document.context.isDisposed || model.getValueLength() > nyalaLanguageLimit) {
			return undefined;
		}
		const context = document.context;
		const binding = context.binding;
		const sql = nyalaSqlCompletion(model.getValue(), model.getOffsetAt(position), binding?.driver, inspect);
		if (!sql) {
			return undefined;
		}
		const range = Range.fromPositions(model.getPositionAt(sql.start), model.getPositionAt(sql.end));
		const session = this.session(context);
		const handle = session?.handle;
		const catalog = handle && this.connections.catalog(handle.profileId);
		const version = model.getVersionId();
		const current = () => !token.isCancellationRequested && !model.isDisposed() && model.getVersionId() === version &&
			!document.isDisposed && this.documents.peek(id) === document && !context.isDisposed && context.binding === binding &&
			(!handle || (this.session(context)?.handle === handle && this.connections.catalog(handle.profileId) === catalog));
		const read = async (request: MetadataRequest) => {
			if (!handle || !catalog || !current()) {
				return undefined;
			}
			const answer = await raceCancellation(this.metadata(handle, catalog, request), token);
			return current() ? answer : undefined;
		};
		const defaultSchema = session?.defaultSchema;
		const dialect = binding?.driver;
		const database = sql.database && sqlIdentifierKey(sql.database, dialect);
		const sources = database ? sql.sources.filter(source => sqlIdentifierKey(source.schema ?? defaultSchema ?? (dialect === 'sqlite' ? 'main' : ''), dialect) === database) : sql.sources;
		// Describe requires an exact catalog name. SQLite resolves ASCII case variants even
		// in quoted identifiers, but the root catalog only identifies objects in main.
		const physicalObject = (source: INyalaCompletionSource) => {
			const schema = source.schema ?? defaultSchema;
			if (dialect !== 'sqlite' || !catalog || (schema && sqlIdentifierKey(schema, dialect) !== 'main')) {
				return { schema, name: source.name };
			}
			const key = sqlIdentifierKey(source.name, dialect);
			const matches = (name: string) => name.length === key.length && sqlIdentifierKey(name, dialect) === key;
			const name = catalog.tables.find(matches) ?? catalog.views.find(matches) ?? source.name;
			return { schema: schema ? 'main' : undefined, name };
		};
		return { sql, range, sources, handle, defaultSchema, dialect, read, current, physicalObject };
	}

	async provideCompletionItems(model: ITextModel, position: Position, _context: CompletionContext, token: CancellationToken): Promise<CompletionList | undefined> {
		const request = this.request(model, position, token, false);
		if (!request) {
			return undefined;
		}
		const { sql, sources, range, handle, dialect, defaultSchema, read, current } = request;
		const suggestions: CompletionItem[] = [];
		const quote = (name: string) => quoteIdentifier(name, dialect ?? 'sqlite');
		if (!sql.qualifier && (!sql.relations || !handle)) {
			for (const word of keywords) {
				suggestions.push({ label: word, kind: CompletionItemKind.Keyword, insertText: word, range, sortText: '2' + word });
			}
			if (!sql.relations) {
				for (const snippet of snippets) {
					suggestions.push({ ...snippet, kind: CompletionItemKind.Snippet, insertTextRules: CompletionItemInsertTextRule.InsertAsSnippet, range, sortText: '3' + snippet.label });
				}
			}
		}

		if (sql.relations) {
			if (!sql.qualifier) {
				for (const name of sql.ctes) {
					suggestions.push({ label: name, kind: CompletionItemKind.Reference, detail: localize('nyala.completion.cte', "Common table expression"), insertText: quote(name), range, sortText: '0' + name });
				}
			}
			if (!handle) {
				return { suggestions };
			}
			const typed = model.getValueInRange(Range.fromPositions(range.getStartPosition(), position)).toLowerCase();
			let incomplete = false;
			const scopes = sql.qualifier || dialect === 'sqlite' ? [sql.qualifier] : [undefined, defaultSchema];
			for (const schema of scopes) {
				const prefix = !sql.qualifier && schema ? quote(schema) + '.' : '';
				let cursor: string | undefined;
				for (let i = 0; i < maxPages; i++) {
					const page = await read({ schema, cursor, objects: !!schema || dialect === 'sqlite' });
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
						const detail = dialect === 'mysql' && schema === undefined ? localize('nyala.completion.database', "Database") : item.detail;
						suggestions.push({ label: item.name, kind: item.kind, detail, insertText: prefix + quote(item.name), range, sortText: (schema ? '0' : '1') + item.name });
					}
					break;
				}
			}
			return { suggestions, incomplete };
		}

		let remaining = maxColumns;
		let lookups = maxSources;
		for (const source of sources.slice(0, maxSources)) {
			const prefix = !sql.qualifier && sources.length > 1 && source.alias ? quote(source.alias) + '.' : '';
			for (const field of projectedFields(source)) {
				if (!remaining) {
					break;
				}
				if (typeof field === 'string') {
					suggestions.push({
						label: field, kind: CompletionItemKind.Field, detail: localize('nyala.completion.projection', "Output of {0}", source.alias),
						insertText: prefix + quote(field), range, sortText: '0' + field,
					});
					remaining--;
				} else if (handle && lookups > 0) {
					lookups--;
					const columns = await read(request.physicalObject(field));
					if (!columns || !current()) {
						return undefined;
					}
					for (const column of columns.items.slice(0, remaining)) {
						suggestions.push({
							label: column.name, kind: column.kind, detail: source.alias + ' · ' + column.detail,
							insertText: prefix + quote(column.name), range, sortText: '0' + column.name,
						});
						remaining--;
					}
				}
			}
		}
		return { suggestions };
	}

	/** Resolve only a single physical origin. A failed lookup or ambiguous JOIN cannot pick a target. */
	async symbolAt(model: ITextModel, position: Position, token: CancellationToken): Promise<{ hover: Hover; location: INyalaObjectLocation; current: () => boolean } | undefined> {
		const request = this.request(model, position, token, true);
		if (!request?.handle || !request.sql.symbol) {
			return undefined;
		}
		const { sql, range, handle, dialect, current, read } = request;
		const sources = sql.relation ? [sql.relation] : request.sources;
		if (sources.length > maxSources || (sql.qualifier && sources.length > 1)) {
			return undefined;
		}
		const symbol = request.sql.symbol;
		const fieldKey = (name: string) => dialect === 'mysql' ? name.toLowerCase() : sqlIdentifierKey(name, dialect);
		const key = fieldKey(symbol);
		let result: { hover: Hover; location: INyalaObjectLocation; current: () => boolean } | undefined;
		for (const source of sources) {
			if (source.projection) {
				return undefined;
			}
			const object = request.physicalObject(source);
			const answer = await read(object);
			if (!answer?.items.length || !current()) {
				return undefined;
			}
			const field = sql.relation ? undefined : answer.items.find(item => fieldKey(item.name) === key);
			if (!sql.relation && !field) {
				continue;
			}
			if (result) {
				return undefined;
			}
			const location = { handle, ...object, column: field?.name };
			const title = [object.schema, object.name, field?.name].filter(Boolean).join('.');
			const fields = field ? [field] : answer.items.slice(0, 12);
			const lines = fields.map(item => [item.name, item.detail, item.nullable === false ? 'NOT NULL' : '', item.primaryKey ? 'PRIMARY KEY' : ''].filter(Boolean).join(' '));
			const note = new MarkdownString().appendText(title).appendCodeblock('sql', lines.join('\n'));
			if (!field && answer.items.length > fields.length) {
				note.appendText(localize('nyala.hover.more', "{0} more columns", answer.items.length - fields.length));
			}
			result = { hover: { contents: [note], range }, location, current };
		}
		return result;
	}

	async provideHover(model: ITextModel, position: Position, token: CancellationToken): Promise<Hover | undefined> {
		const result = await this.symbolAt(model, position, token);
		return result?.current() ? result.hover : undefined;
	}
}

/** Walk wildcard projections once even when a CTE is referenced recursively or through several joins. */
function* projectedFields(source: INyalaCompletionSource): Iterable<string | INyalaCompletionSource> {
	const pending = [source];
	const seen = new Set<INyalaCompletionSource>();
	while (pending.length && seen.size < 128) {
		const next = pending.pop()!;
		if (seen.has(next)) {
			continue;
		}
		seen.add(next);
		if (next.projection) {
			yield* next.projection.names;
			pending.push(...next.projection.stars.slice(0, maxSources).reverse());
		} else {
			yield next;
		}
	}
}
