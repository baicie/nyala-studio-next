/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { hasKey } from '../../../../../base/common/types.js';
import { DeferredPromise } from '../../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { URI } from '../../../../../base/common/uri.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { CompletionItemKind, CompletionTriggerKind } from '../../../../../editor/common/languages.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { createTextModel } from '../../../../../editor/test/common/testTextModel.js';
import { INyalaMetadataDescribeResult, INyalaMetadataListObjectsResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaRuntimeState } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { INyalaCatalog, INyalaConnectionHandle, INyalaConnectionService, INyalaConnectionState } from '../../connections/common/nyalaConnectionService.js';
import { NyalaQueryCompletionProvider } from '../../query/common/nyalaQueryCompletion.js';
import { NyalaQueryContext } from '../../query/common/nyalaQueryContext.js';
import { NyalaQueryDocument } from '../../query/common/nyalaQueryDocument.js';
import { nyalaQueryResource, queryIdOf } from '../../query/common/nyalaQueryResource.js';

function columns(...names: string[]): INyalaMetadataDescribeResult {
	return { columns: names.map((name, ordinal) => ({ name, ordinal, nativeType: 'text', nullable: false })) };
}

function connected(id: string, driver: 'postgresql' | 'mysql' = 'postgresql', database = id): INyalaConnectionState {
	return {
		profile: {
			profileId: id, displayName: id,
			target: { driver, database, host: 'db.example.test', port: driver === 'mysql' ? 3306 : 5432, sslMode: 'verify-full', user: 'reader', readOnly: true }
		},
		status: 'connected',
		handle: { profileId: id, sessionId: 's_' + id, sessionGeneration: 2, runtimeGeneration: 3 },
	};
}

function catalog(): INyalaCatalog {
	return { schemas: ['public', 'analytics', 'a"b'], tables: [], views: [], indexes: [] };
}

class Metadata extends mock<INyalaConnectionService>() {
	override runtimeState: INyalaRuntimeState = { status: 'ready', generation: 3, supportsPostgreSQL: true, supportsMySQL: true };
	override connections = [connected('a'), connected('b'), connected('one', 'mysql', 'ShopA'), connected('two', 'mysql', 'ShopB')];
	override canUsePostgreSQL = true;
	override canUseMySQL = true;
	root = catalog();
	override catalog() { return this.root; }
	readonly calls: string[] = [];
	pages: INyalaMetadataListObjectsResult[] = [];
	pending: DeferredPromise<INyalaMetadataDescribeResult> | undefined;
	fail = false;

	override async listObjects(handle: INyalaConnectionHandle, kinds: readonly string[], cursor?: string, schema?: string): Promise<INyalaMetadataListObjectsResult> {
		this.calls.push([handle.sessionId, kinds.join(','), cursor, schema].join(':'));
		return this.pages.shift() ?? {
			objects: [{ kind: 'table', name: 'events', schema }, { kind: 'view', name: 'a"view', schema }],
			hasMore: true, nextCursor: 'later'
		};
	}

	override async describe(handle: INyalaConnectionHandle, object: { name: string; schema?: string }): Promise<INyalaMetadataDescribeResult> {
		this.calls.push([handle.sessionId, object.schema, object.name].join(':'));
		if (this.fail) {
			throw new Error('transient metadata error');
		}
		return this.pending?.p ?? columns('only_' + handle.profileId, 'label"with quote');
	}
}

suite('Nyala SQL completion', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	let metadata: Metadata;
	let documents: Map<string, NyalaQueryDocument>;
	let provider: NyalaQueryCompletionProvider;

	setup(() => {
		metadata = new Metadata();
		documents = new Map();
		provider = new NyalaQueryCompletionProvider({ peek: id => documents.get(id) }, metadata);
	});

	function tab(sql: string, profile = 'a', uri = nyalaQueryResource('q_' + documents.size)) {
		const offset = sql.indexOf('|');
		assert.ok(offset >= 0);
		const model = store.add(createTextModel(sql.replace('|', ''), 'sql', {}, uri));
		const position = model.getPositionAt(offset);
		const queryId = queryIdOf(uri) ?? 'foreign';
		const context = store.add(new NyalaQueryContext(queryId));
		const document = new class extends mock<NyalaQueryDocument>() {
			override readonly context = context;
			override get isDisposed() { return context.isDisposed; }
			override getModel(): ITextModel { return model; }
		}();
		documents.set(queryId, document);
		const bind = (id: string) => {
			const row = metadata.connections.find(state => state.profile.profileId === id)!;
			const target = row.profile.target;
			context.bind({ ...row.handle!, driver: target.driver, profileName: id }, {
				readOnly: true, defaultDatabase: target.driver === 'sqlite' ? undefined : target.database
			});
		};
		if (profile) {
			bind(profile);
		}
		const complete = async (token = CancellationToken.None) => {
			const result = await provider.provideCompletionItems(model, position, { triggerKind: CompletionTriggerKind.Invoke }, token);
			return result?.suggestions ?? [];
		};
		return { model, context, complete, bind, position };
	}

	test('only live Nyala SQL models receive suggestions and offline tabs only see keywords', async () => {
		const offline = tab('SEL|', '');
		const keyword = (await offline.complete()).find(item => item.label === 'SELECT');
		assert.strictEqual(keyword?.kind, CompletionItemKind.Keyword);
		assert.deepStrictEqual(await tab('SELECT * FROM public.|', '', URI.file('/tmp/query.sql')).complete(), []);
		assert.deepStrictEqual(await tab('SEL|', '', URI.parse('nyala-query://remote/file')).complete(), []);
		const orphan = tab('SELECT * FROM public.|');
		documents.clear();
		assert.deepStrictEqual(await orphan.complete(), []);
		assert.deepStrictEqual(metadata.calls, []);
	});

	test('MySQL never invokes PostgreSQL metadata completion even when PostgreSQL is also available', async () => {
		const query = tab('SELECT p.| FROM inventory.probe AS p');
		query.context.bind({ ...query.context.binding!, driver: 'mysql' }, { readOnly: true });
		assert.deepStrictEqual(await query.complete(), []);
		assert.deepStrictEqual(metadata.calls, []);
	});

	test('MySQL offers databases, tables and views using the tab database and quotes every identifier separately', async () => {
		metadata.root = { ...catalog(), schemas: ['ShopA', 'ShopB', 'db`x'] };
		metadata.pages = [
			{ objects: [{ kind: 'table', name: 'It`ems', schema: 'ShopA' }], hasMore: false, nextCursor: null },
			{ objects: [{ kind: 'view', name: 'Recent`Orders', schema: 'db`x' }], hasMore: false, nextCursor: null },
		];
		const first = tab('SELECT * FROM It|em', 'one');
		const choices = await first.complete();
		const table = choices.find(item => item.label === 'It`ems')!;
		assert.deepStrictEqual([
			choices.find(item => item.label === 'db`x')?.insertText,
			table.insertText, first.model.getValueInRange(hasKey(table.range, { insert: true }) ? table.range.insert : table.range),
		], ['`db``x`', '`ShopA`.`It``ems`', 'Item']);
		const joined = tab('SELECT * FROM Items i JOIN `db``x`.|', 'one');
		const views = await joined.complete();
		assert.deepStrictEqual(views.map(item => [item.kind, item.insertText]), [[CompletionItemKind.Interface, '`Recent``Orders`']]);
		await joined.complete();
		assert.deepStrictEqual(metadata.calls, ['s_one:table,view::ShopA', 's_one:table,view::db`x']);
	});

	test('MySQL resolves aliases before FROM, keeps identifier case and isolates subqueries and statements', async () => {
		const pending = metadata.pending = new DeferredPromise<INyalaMetadataDescribeResult>();
		await pending.complete(columns('Field`Name'));
		const query = tab('SELECT 1 FROM other m; SELECT COUNT(`m``x`.|) FROM `db``x`.`Order``View` AS `m``x` WHERE EXISTS (SELECT 1 FROM wrong `m``x`)', 'one');
		assert.deepStrictEqual((await query.complete()).map(item => item.insertText), ['`Field``Name`']);
		await tab('SELECT 1 FROM OuterT m WHERE EXISTS (SELECT m.| FROM ShopB.InnerView m)', 'one').complete();
		const joined = await tab('SELECT | FROM Items AS i JOIN ShopB.Orders o ON i.id = o.id', 'one').complete();
		assert.deepStrictEqual(joined.filter(item => item.kind === CompletionItemKind.Field).map(item => item.insertText), ['`i`.`Field``Name`', '`o`.`Field``Name`']);
		assert.deepStrictEqual(metadata.calls, ['s_one:db`x:Order`View', 's_one:ShopB:InnerView', 's_one:ShopA:Items', 's_one:ShopB:Orders']);
	});

	test('MySQL resolves database.table.column and only sources in the current UNION branch', async () => {
		await tab('SELECT ShopB.Items.| FROM ShopA.Items JOIN ShopB.Items', 'one').complete();
		await tab('SELECT id FROM Wrong p UNION ALL SELECT p.| FROM Correct p', 'one').complete();
		assert.deepStrictEqual(metadata.calls, ['s_one:ShopB:Items', 's_one:ShopA:Correct']);
	});

	test('MySQL ignores quoted strings, identifiers and comments while resolving real aliases', async () => {
		for (const sql of [
			'SELECT \'a\\\' FROM ShopA.|\'', 'SELECT "a\\" FROM ShopA.|"', 'SELECT `a`` FROM ShopA.|`',
			'SELECT 1 # FROM ShopA.|', 'SELECT 1 -- FROM ShopA.|', 'SELECT /* FROM ShopA.| */ 1', '/*! SELECT * FROM ShopA.| */',
			'SELECT t.| FROM "ShopB".Items t', 'SELECT "ShopB".Items.| FROM Items',
		]) {
			assert.deepStrictEqual(await tab(sql, 'one').complete(), [], sql);
		}
		await tab('SELECT "FROM Wrong x;", p.| # JOIN wrong p\nFROM `select` p /* JOIN nope p */', 'one').complete();
		assert.deepStrictEqual(metadata.calls, ['s_one:ShopA:select']);
	});

	test('MySQL ignores late fields after switching databases and invalidates cached metadata on refresh and connector disable', async () => {
		const query = tab('SELECT t.| FROM Probe t', 'one');
		const pending = metadata.pending = new DeferredPromise<INyalaMetadataDescribeResult>();
		const oldRequest = query.complete();
		metadata.pending = undefined;
		query.bind('two');
		assert.ok((await query.complete()).some(item => item.insertText === '`only_two`'));
		await pending.complete(columns('only_one'));
		assert.deepStrictEqual(await oldRequest, []);
		await query.complete();
		metadata.root = catalog();
		await query.complete();
		metadata.canUseMySQL = false;
		assert.deepStrictEqual(await query.complete(), []);
		assert.deepStrictEqual(metadata.calls, ['s_one:ShopA:Probe', 's_two:ShopB:Probe', 's_two:ShopB:Probe']);
	});

	test('FROM and JOIN offer schemas and scoped tables and views, replace the word and skip unnecessary pages', async () => {
		const query = tab('SELECT * FROM ev|ent');
		const items = await query.complete();
		assert.strictEqual(items.find(item => item.label === 'a"b')?.insertText, '"a""b"');
		const table = items.find(item => item.label === 'events')!;
		assert.strictEqual(table.insertText, '"public"."events"');
		assert.strictEqual(query.model.getValueInRange(hasKey(table.range, { insert: true }) ? table.range.insert : table.range), 'event');
		const joined = tab('SELECT * FROM public.t JOIN analytics.|');
		const matches = await joined.complete();
		assert.strictEqual(matches.find(item => item.label === 'a"view')?.insertText, '"a""view"');
		assert.ok(!matches.some(item => item.label === 'public'));
		await joined.complete();
		assert.deepStrictEqual(metadata.calls, ['s_a:table,view::public', 's_a:table,view::analytics']);
	});

	test('a missing prefix can reach later tables without an unbounded catalog scan', async () => {
		const page = (name: string, cursor: string): INyalaMetadataListObjectsResult => ({
			objects: [{ kind: 'table', name, schema: 'analytics' }], hasMore: true, nextCursor: cursor
		});
		metadata.pages = [page('events', 'p2'), page('later_table', 'p3'), page('more', 'p4'), page('zebra', 'p5')];
		const initial = await tab('SELECT * FROM analytics.|').complete();
		assert.ok(initial.some(item => item.label === 'events'));
		assert.strictEqual(metadata.calls.length, 1);
		const next = await tab('SELECT * FROM analytics.lat|').complete();
		assert.ok(next.some(item => item.label === 'later_table'));
		assert.strictEqual(metadata.calls.length, 2);
		await tab('SELECT * FROM analytics.zeb|').complete();
		assert.deepStrictEqual(metadata.calls, ['s_a:table,view::analytics', 's_a:table,view:p2:analytics', 's_a:table,view:p3:analytics']);
	});

	test('schema continuations use their own cursor, and explicit identifiers resolve without loading the catalog', async () => {
		metadata.root = { ...catalog(), schemaCursor: 'moreSchemas' };
		metadata.pages = [
			{ objects: [{ kind: 'schema', name: 'sales' }], hasMore: false, nextCursor: null },
			{ objects: [], hasMore: false, nextCursor: null }
		];
		const next = await tab('SELECT * FROM sa|').complete();
		assert.ok(next.some(item => item.label === 'sales' && item.kind === CompletionItemKind.Module));
		await tab('SELECT "T".| FROM "Mixed"."Events" AS "T"').complete();
		assert.deepStrictEqual(metadata.calls, ['s_a:schema:moreSchemas:', 's_a:table,view::public', 's_a:Mixed:Events']);
	});

	test('describes the correct alias even before FROM, preserving escaped identifiers and ignoring other statements', async () => {
		const query = tab('SELECT x FROM other p; SELECT p.la| FROM public.t t LEFT JOIN "a""b"."Mixed.Table" AS p ON p.id = t.id; SELECT p.bad FROM wrong p');
		const fields = await query.complete();
		assert.strictEqual(fields.find(item => item.label === 'label"with quote')?.insertText, '"label""with quote"');
		assert.deepStrictEqual(metadata.calls, ['s_a:a"b:Mixed.Table']);
	});

	test('unqualified SELECT and WHERE expressions offer columns and distinguish joined sources', async () => {
		const single = await tab('SELECT | FROM EVENTS').complete();
		assert.ok(single.some(item => item.kind === CompletionItemKind.Field && item.insertText === '"only_a"'));
		const joined = await tab('SELECT * FROM events e JOIN analytics.items i ON e.id=i.id WHERE |').complete();
		assert.deepStrictEqual(joined.filter(item => item.label === 'only_a').map(item => item.insertText), ['"e"."only_a"', '"i"."only_a"']);
		assert.deepStrictEqual(metadata.calls, ['s_a:public:events', 's_a:analytics:items']);
	});

	test('comments, quoted regions and unrelated SQL do not trigger metadata calls', async () => {
		for (const sql of [
			'SELECT \'x FROM public.|\'', 'SELECT E\'escaped\\\' FROM public.|\'', 'SELECT "my | column" FROM other',
			'SELECT $tag$a; FROM public.|$tag$', 'SELECT $$ FROM public.|', 'SELECT 1 -- FROM public.|',
			'/* outer /* inner */ SELECT | FROM t */', 'SELECT x FROM t /* |', 'SELECT a.| FROM x b; SELECT 1 FROM t a'
		]) {
			assert.deepStrictEqual(await tab(sql).complete(), [], sql);
		}
		assert.deepStrictEqual(metadata.calls, []);
		await tab('/* FROM fake */ SELECT t.| FROM real t -- JOIN other t').complete();
		assert.deepStrictEqual(metadata.calls, ['s_a:public:real']);
	});

	test('identically named objects in two query tabs stay separate across a connection change', async () => {
		const a = tab('SELECT p.| FROM public.probe p');
		const b = tab('SELECT p.| FROM public.probe p', 'b');
		const pending = metadata.pending = new DeferredPromise<INyalaMetadataDescribeResult>();
		const old = a.complete();
		metadata.pending = undefined;
		a.context.beginSwitch('b');
		assert.deepStrictEqual(await a.complete(), []);
		a.bind('b');
		assert.ok((await b.complete()).some(item => item.label === 'only_b'));
		await pending.complete(columns('only_a'));
		assert.deepStrictEqual(await old, []);
		assert.ok((await a.complete()).some(item => item.label === 'only_b'));
		assert.deepStrictEqual(metadata.calls, ['s_a:public:probe', 's_b:public:probe']);
	});

	test('cancellation returns immediately even when metadata has not answered, without issuing further calls', async () => {
		const source = store.add(new CancellationTokenSource());
		const query = tab('SELECT | FROM t JOIN u ON t.id=u.id');
		const pending = metadata.pending = new DeferredPromise<INyalaMetadataDescribeResult>();
		const request = query.complete(source.token);
		source.cancel();
		assert.deepStrictEqual(await request, []);
		assert.deepStrictEqual(metadata.calls, ['s_a:public:t']);
		await pending.complete(columns('late'));
	});

	test('edits, closure, refresh, reconnect and runtime changes invalidate an outstanding reply', async () => {
		for (const change of ['edit', 'release', 'refresh', 'reconnect', 'runtime']) {
			metadata.root = catalog();
			const query = tab('SELECT t.| FROM t');
			const pending = metadata.pending = new DeferredPromise<INyalaMetadataDescribeResult>();
			const request = query.complete();
			switch (change) {
				case 'edit': query.model.setValue('SELECT 1'); break;
				case 'release': query.context.dispose(); break;
				case 'refresh': metadata.root = catalog(); break;
				case 'reconnect': metadata.connections[0] = { ...connected('a'), handle: { ...connected('a').handle!, sessionGeneration: 5 } }; break;
				case 'runtime': metadata.runtimeState = { status: 'ready', generation: 4 }; break;
			}
			await pending.complete(columns('late'));
			assert.deepStrictEqual(await request, [], change);
		}
		assert.strictEqual(metadata.calls.length, 5);
	});

	test('a failed lookup is retryable, refresh drops cached fields and unavailable connectors stay offline', async () => {
		const query = tab('SELECT t.| FROM t');
		metadata.fail = true;
		assert.deepStrictEqual(await query.complete(), []);
		metadata.fail = false;
		assert.ok((await query.complete()).some(item => item.label === 'only_a'));
		metadata.root = catalog();
		await query.complete();
		metadata.canUsePostgreSQL = false;
		assert.deepStrictEqual(await query.complete(), []);
		assert.strictEqual(metadata.calls.length, 3);
	});

	test('offers CTE names, renamed projections, derived columns and editable SQL snippets while offline', async () => {
		const joined = tab('WITH x(a, b) AS (SELECT id, site FROM t) SELECT d.| FROM x JOIN (SELECT id AS foo, source.label bar, 1 + 2 AS sum FROM source) AS d ON d.foo = x.a', '');
		assert.deepStrictEqual((await joined.complete()).map(item => item.label), ['foo', 'bar', 'sum']);
		const named = await tab('WITH x(a, b) AS (VALUES (1, 2)) SELECT x.| FROM x', '').complete();
		assert.deepStrictEqual(named.map(item => item.insertText), ['"a"', '"b"']);
		const cte = await tab('WITH sample AS (SELECT 1 AS value) SELECT * FROM sa|', '').complete();
		assert.ok(cte.some(item => item.insertText === '"sample"'));
		const snippets = await tab('sel|', '').complete();
		assert.ok(snippets.some(item => item.kind === CompletionItemKind.Snippet && item.insertText.includes('${1:')));
		assert.deepStrictEqual(metadata.calls, []);
	});

	test('resolves chained wildcard projections without treating a CTE or derived alias as a database table', async () => {
		const query = tab('WITH a AS (SELECT p.* FROM analytics.records p), b AS (SELECT * FROM a) SELECT d.| FROM (SELECT b.* FROM b) d');
		assert.ok((await query.complete()).some(item => item.label === 'only_a'));
		assert.deepStrictEqual(metadata.calls, ['s_a:analytics:records']);
		const shadow = await tab('WITH w AS (SELECT a AS label FROM events) SELECT z.| FROM w z JOIN wrong q ON true').complete();
		assert.deepStrictEqual(shadow.map(item => item.label), ['label']);
		assert.deepStrictEqual(metadata.calls, ['s_a:analytics:records']);
	});

	test('resolves correlated aliases, comma joins, nested CTE shadowing and set branches in the visible scope', async () => {
		await tab('SELECT 1 FROM outer_table a WHERE EXISTS (SELECT a.| FROM inner_table b WHERE a.id = b.id)').complete();
		await tab('SELECT c.| FROM first a, second b LEFT OUTER JOIN third c ON b.id=c.id').complete();
		await tab('SELECT a FROM wrong z UNION ALL SELECT z.| FROM right_table z').complete();
		assert.deepStrictEqual(metadata.calls, ['s_a:public:outer_table', 's_a:public:third', 's_a:public:right_table']);
		const nested = await tab('WITH c AS (SELECT 1 AS a) SELECT * FROM c WHERE EXISTS (WITH c AS (SELECT 2 AS b) SELECT c.| FROM c)').complete();
		assert.deepStrictEqual(nested.map(item => item.label), ['b']);
	});

	test('SQLite uses the tab catalog without a schema argument and supports escaped identifiers', async () => {
		metadata.connections.push({
			profile: { profileId: 's', displayName: 'local', target: { driver: 'sqlite', path: '/test.sqlite', readOnly: true } },
			status: 'connected', handle: { profileId: 's', sessionId: 's_s', sessionGeneration: 2, runtimeGeneration: 3 },
		});
		metadata.root = { tables: ['Order'], views: ['Recent'], indexes: [] };
		const cte = await tab('WITH Report AS (SELECT a AS col FROM base) SELECT r.| FROM report AS R', 's').complete();
		assert.deepStrictEqual(cte.map(item => item.label), ['col']);
		const derived = tab('WITH Report AS (SELECT a AS col FROM base) SELECT r.c|ol FROM report AS r', 's');
		assert.strictEqual(await provider.symbolAt(derived.model, derived.position, CancellationToken.None), undefined);
		assert.deepStrictEqual(metadata.calls, []);
		assert.deepStrictEqual((await tab('SELECT * FROM |', 's').complete()).map(item => item.insertText), ['"Order"', '"Recent"']);
		const fields = await tab('SELECT t.| FROM [Order] AS T', 's').complete();
		assert.ok(fields.some(item => item.insertText === '"only_s"'));
		assert.deepStrictEqual(metadata.calls, ['s_s::Order']);
		await tab('SELECT t.| FROM [orDER] AS T', 's').complete();
		const query = tab('SELECT t.Only_|S FROM [ORDER] t', 's');
		const field = await provider.symbolAt(query.model, query.position, CancellationToken.None);
		assert.strictEqual(field?.location.name, 'Order');
		assert.strictEqual(field?.location.column, 'only_s');
		const view = tab('SELECT * FROM re|cent', 's');
		const table = await provider.symbolAt(view.model, view.position, CancellationToken.None);
		assert.strictEqual(table?.location.name, 'Recent');
		await tab('SELECT q.| FROM MAIN.recent q', 's').complete();
		await tab('SELECT q.| FROM other.recent q', 's').complete();
		assert.deepStrictEqual(metadata.calls, ['s_s::Order', 's_s::Recent', 's_s:main:Recent', 's_s:other:recent']);
	});

	test('hover and navigation identify the tab, resolved schema, quoted column or table and reuse the scoped catalog', async () => {
		const query = tab('SELECT e."label|""with quote" FROM analytics.events e');
		const symbol = await provider.symbolAt(query.model, query.position, CancellationToken.None);
		assert.deepStrictEqual(symbol?.location, { handle: metadata.connections[0].handle, schema: 'analytics', name: 'events', column: 'label"with quote' });
		assert.ok(symbol?.hover.contents[0].value.includes('text NOT NULL'));
		assert.ok(!symbol?.hover.contents[0].isTrusted);
		const relation = tab('SELECT * FROM analytics.ev|ents');
		const table = await provider.symbolAt(relation.model, relation.position, CancellationToken.None);
		assert.ok(table?.hover.contents[0].value.includes('only_a'));
		assert.deepStrictEqual(metadata.calls, ['s_a:analytics:events']);
		const mysql = tab('SELECT a.on|ly_one FROM Events a', 'one');
		const target = await provider.symbolAt(mysql.model, mysql.position, CancellationToken.None);
		assert.deepStrictEqual(target?.location, { handle: metadata.connections[2].handle, schema: 'ShopA', name: 'Events', column: 'only_one' });
	});

	test('symbol resolution rejects ambiguity, stale catalogs, comments, functions and offline lookups', async () => {
		for (const sql of ['SELECT 1 -- ev|ents', 'SELECT COU|NT(1) FROM events', 'SELECT \'ev|ents\' FROM events']) {
			const query = tab(sql);
			assert.strictEqual(await provider.provideHover(query.model, query.position, CancellationToken.None), undefined);
		}
		const offline = tab('SELECT * FROM ev|ents', '');
		assert.strictEqual(await provider.symbolAt(offline.model, offline.position, CancellationToken.None), undefined);
		assert.deepStrictEqual(metadata.calls, []);
		const join = tab('SELECT only_|a FROM events e JOIN orders o ON true');
		assert.strictEqual(await provider.symbolAt(join.model, join.position, CancellationToken.None), undefined);
		const pending = metadata.pending = new DeferredPromise<INyalaMetadataDescribeResult>();
		const query = tab('SELECT p.on|ly_a FROM product p');
		const lookup = provider.provideHover(query.model, query.position, CancellationToken.None);
		metadata.root = catalog();
		await pending.complete(columns('only_a'));
		assert.strictEqual(await lookup, undefined);
	});
});
