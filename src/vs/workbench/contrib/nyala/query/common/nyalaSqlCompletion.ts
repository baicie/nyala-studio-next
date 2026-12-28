/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { NyalaSqlDialect } from './nyalaSqlStatements.js';
import { INyalaSqlToken, isSqlComment, scanNyalaSql } from './nyalaSqlTokens.js';

interface IPart extends INyalaSqlToken {
	readonly children?: IPart[];
}

interface IProjection {
	readonly names: readonly string[];
	readonly stars: readonly INyalaCompletionSource[];
}

export interface INyalaCompletionSource {
	readonly schema?: string;
	readonly name: string;
	readonly alias: string;
	readonly nameStart: number;
	readonly aliasStart?: number;
	/** Present even when the derived table's columns cannot be inferred. */
	readonly projection?: IProjection;
}

export interface INyalaSqlCompletion {
	readonly start: number;
	readonly end: number;
	readonly relations: boolean;
	readonly qualifier?: string;
	readonly database?: string;
	readonly sources: readonly INyalaCompletionSource[];
	readonly ctes: readonly string[];
	readonly symbol?: string;
	readonly relation?: INyalaCompletionSource;
}

const reserved = new Set([
	'select', 'distinct', 'from', 'as', 'join', 'inner', 'left', 'right', 'full', 'outer', 'cross', 'natural',
	'on', 'using', 'where', 'group', 'order', 'by', 'having', 'offset', 'limit', 'union', 'intersect', 'except',
	'window', 'fetch', 'for', 'with', 'all', 'and', 'or', 'in', 'is', 'not', 'null', 'like', 'between', 'case',
	'when', 'then', 'else', 'end', 'exists', 'asc', 'desc', 'lateral', 'straight_join', 'returning', 'into',
]);

function identifier(token: IPart | undefined): string | undefined {
	return token?.name && (token.kind === 'identifier' || !reserved.has(token.name.toLowerCase())) ? token.name : undefined;
}

/** SQLite folds ASCII only. PostgreSQL unquoted names were already folded by the lexer. */
export function sqlIdentifierKey(name: string, dialect: NyalaSqlDialect = 'sqlite'): string {
	return dialect === 'sqlite' ? name.replace(/[A-Z]/g, char => char.toLowerCase()) : name;
}

function startsQuery(group: IPart): boolean {
	return /^(select|with|values)$/i.test(group.children?.[0]?.raw ?? '');
}

/** Collapse parentheses once. Function arguments and JOIN predicates stay in their outer SELECT. */
function groupTokens(tokens: INyalaSqlToken[], end: number): IPart[] | undefined {
	const root: IPart[] = [];
	const stack = [root];
	for (const token of tokens) {
		if (token.raw === '(') {
			if (stack.length > 32) {
				return undefined;
			}
			const children: IPart[] = [];
			stack.at(-1)!.push({ ...token, children, end });
			stack.push(children);
		} else if (token.raw === ')' && stack.length > 1) {
			stack.pop();
			const owner = stack.at(-1)!;
			owner[owner.length - 1] = { ...owner.at(-1)!, end: token.start };
		} else {
			stack.at(-1)!.push(token);
		}
	}
	return root;
}

/** A projected alias or simple column is known locally. Resolve stars lazily from the same session. */
function project(parts: readonly IPart[], sources: readonly INyalaCompletionSource[], dialect: NyalaSqlDialect): IProjection {
	const names: string[] = [];
	const stars = new Set<INyalaCompletionSource>();
	const select = parts.findIndex(part => /^select$/i.test(part.raw));
	if (select < 0) {
		return { names, stars: [] };
	}
	let first = select + 1;
	if (/^(distinct|all)$/i.test(parts[first]?.raw ?? '')) {
		first++;
	}
	for (let i = first; i <= parts.length; i++) {
		const end = i === parts.length || /^(from|where|order|group|limit|having)$/i.test(parts[i].raw);
		if (!end && parts[i].raw !== ',') {
			continue;
		}
		const last = parts[i - 1];
		const previous = parts[i - 2];
		if (last?.raw === '*' && i > first && (first === i - 1 || previous?.raw === '.')) {
			const alias = first === i - 1 ? undefined : sqlIdentifierKey(identifier(parts[i - 3]) ?? '', dialect);
			for (const source of sources.slice(0, 16)) {
				if (alias === undefined || (source.alias.length === alias.length && sqlIdentifierKey(source.alias, dialect) === alias)) {
					stars.add(source);
				}
			}
		} else {
			const name = identifier(last);
			if (name && (first === i - 1 || previous?.raw === '.' || /^as$/i.test(previous?.raw ?? '') ||
				(previous && previous.end < last.start && (previous.kind !== 'symbol' || previous.children || /^\d+$/.test(previous.raw))))) {
				names.push(name);
			}
		}
		first = i + 1;
		if (end) {
			break;
		}
	}
	return { names, stars: [...stars] };
}

interface ICte {
	readonly name: string;
	readonly projection: IProjection;
}

interface IScope {
	readonly ctes: ReadonlyMap<string, ICte>;
	readonly sources: readonly INyalaCompletionSource[];
	readonly outer: readonly INyalaCompletionSource[];
	readonly projection: IProjection;
}

function namedColumns(part: IPart): IProjection {
	return { names: part.children!.map(identifier).filter((name): name is string => !!name), stars: [] };
}

function inside(part: IPart, offset: number): boolean {
	return part.start < offset && offset <= part.end;
}

/** In a set expression only the current branch contributes aliases. Output names come from the first branch. */
function branch(parts: readonly IPart[], start: number, offset: number): readonly IPart[] {
	for (let i = start; i < parts.length; i++) {
		if (/^(union|except|intersect)$/i.test(parts[i].raw)) {
			if (parts[i].start >= offset) {
				return parts.slice(start, i);
			}
			start = i + 1;
		}
	}
	return parts.slice(start);
}

function queryScope(parts: readonly IPart[], offset: number, inherited: ReadonlyMap<string, ICte>, outer: readonly INyalaCompletionSource[], dialect: NyalaSqlDialect): IScope {
	let start = 0;
	let ctes = inherited;
	if (/^with$/i.test(parts[0]?.raw ?? '')) {
		const local = new Map(inherited);
		ctes = local;
		start = /^recursive$/i.test(parts[1]?.raw ?? '') ? 2 : 1;
		while (start < parts.length) {
			if (local.size >= 128) {
				// An unparsed CTE must never be interpreted as a physical relation.
				return { ctes, sources: [], outer: [], projection: { names: [], stars: [] } };
			}
			const name = identifier(parts[start++]);
			if (!name) {
				break;
			}
			const columns = parts[start]?.children ? namedColumns(parts[start++]) : undefined;
			if (!/^as$/i.test(parts[start]?.raw ?? '')) {
				break;
			}
			start++;
			if (/^not$/i.test(parts[start]?.raw ?? '')) {
				start++;
			}
			if (/^materialized$/i.test(parts[start]?.raw ?? '')) {
				start++;
			}
			const body = parts[start++];
			if (!body?.children) {
				break;
			}
			// Even an unresolved recursive reference must never fall through to a physical table.
			const key = sqlIdentifierKey(name, dialect);
			local.set(key, { name, projection: columns ?? { names: [], stars: [] } });
			if (inside(body, offset)) {
				return queryScope(body.children, offset, local, outer, dialect);
			}
			local.set(key, { name, projection: columns ?? queryScope(body.children, -1, local, [], dialect).projection });
			if (parts[start]?.raw !== ',' || parts[start].start >= offset && offset >= 0) {
				break;
			}
			start++;
		}
	}

	const current = branch(parts, start, offset);
	const sources: INyalaCompletionSource[] = [];
	let inFrom = false;
	for (let i = 0; i < current.length; i++) {
		const part = current[i];
		if (/^(where|group|order|having|offset|limit|window|fetch|for)$/i.test(part.raw)) {
			inFrom = false;
		}
		if (!/^(from|join|straight_join)$/i.test(part.raw) && !(inFrom && part.raw === ',')) {
			continue;
		}
		inFrom = true;
		let j = i + 1;
		const lateral = /^lateral$/i.test(current[j]?.raw ?? '');
		if (lateral || /^only$/i.test(current[j]?.raw ?? '')) {
			j++;
		}
		let schema: string | undefined;
		if (current[j + 1]?.raw === '.') {
			schema = identifier(current[j]);
			if (!schema) {
				continue;
			}
			j += 2;
		}
		const token = current[j++];
		if (!token) {
			continue;
		}
		const derived = startsQuery(token);
		const name = identifier(token);
		if (!derived && (!name || current[j]?.children || current[j]?.raw === '.')) {
			continue;
		}
		if (/^as$/i.test(current[j]?.raw ?? '')) {
			j++;
		}
		const alias = identifier(current[j]);
		let projection = !schema && name ? ctes.get(sqlIdentifierKey(name, dialect))?.projection : undefined;
		if (derived) {
			if (inside(token, offset)) {
				return queryScope(token.children!, offset, ctes, lateral ? [...sources, ...outer] : [], dialect);
			}
			projection = queryScope(token.children!, -1, ctes, [], dialect).projection;
		}
		if (alias && current[j + 1]?.children) {
			projection = namedColumns(current[j + 1]);
		}
		sources.push({ schema, name: name ?? alias ?? '', alias: alias ?? name ?? '', nameStart: token.start, aliasStart: alias ? current[j].start : undefined, projection });
	}
	// A nested SELECT in an expression may reference aliases in its outer query.
	let container = current;
	for (; ;) {
		const nested = container.find(part => part.children && inside(part, offset));
		if (!nested) {
			break;
		}
		if (startsQuery(nested)) {
			return queryScope(nested.children!, offset, ctes, [...sources, ...outer], dialect);
		}
		container = nested.children!;
	}
	return { ctes, sources, outer, projection: project(current, sources, dialect) };
}

export function nyalaSqlCompletion(sql: string, offset: number, dialect: NyalaSqlDialect = 'sqlite', inspect = false): INyalaSqlCompletion | undefined {
	const scanned = scanNyalaSql(sql, dialect);
	if (!scanned) {
		return undefined;
	}
	const tokens: INyalaSqlToken[] = [];
	for (const token of scanned) {
		if (token.raw === ';') {
			if (token.start >= offset) {
				break;
			}
			tokens.length = 0;
		} else if ((isSqlComment(token) || token.kind === 'literal' || token.kind === 'parameter' || (token.kind === 'identifier' && !inspect)) &&
			token.start < offset && (offset < token.end || (offset === token.end && (token.unclosed || token.kind === 'line')))) {
			return undefined;
		} else if (!isSqlComment(token)) {
			tokens.push(token);
		}
	}
	const parts = groupTokens(tokens, sql.length);
	if (!parts) {
		return undefined;
	}
	const editing = tokens.find(token => token.name && (inspect || token.kind === 'word') && token.start <= offset && offset <= token.end);
	const start = editing?.start ?? offset;
	const end = editing?.end ?? offset;
	const before = tokens.filter(token => token.start < start);
	const qualified = before.at(-1)?.raw === '.';
	const qualifier = qualified ? identifier(before.at(-2)) : undefined;
	const databaseQualified = qualified && before.at(-3)?.raw === '.';
	const database = databaseQualified ? identifier(before.at(-4)) : undefined;
	if ((qualified && !qualifier) || (databaseQualified && !database)) {
		return undefined;
	}
	const prior = before.at(qualified ? -3 : -1);
	const relations = /^(from|join|straight_join|lateral)$/i.test(prior?.raw ?? '');
	const scope = queryScope(parts, offset, new Map(), [], dialect);
	const symbol = identifier(editing);
	const aliasOf = (source: INyalaCompletionSource) => sqlIdentifierKey(source.alias, dialect);
	const symbolKey = symbol && sqlIdentifierKey(symbol, dialect);
	const relation = scope.sources.find(source => source.nameStart === start || source.aliasStart === start) ??
		(tokens[before.length + 1]?.raw === '.' ? scope.sources.find(source => aliasOf(source) === symbolKey) : undefined);
	if (inspect && (!symbol || (!relation && tokens[before.length + 1]?.raw === '('))) {
		return undefined;
	}
	let sources = scope.sources;
	if (qualifier) {
		const key = sqlIdentifierKey(qualifier, dialect);
		sources = sources.filter(source => aliasOf(source) === key);
		if (!sources.length) {
			const correlated = scope.outer.find(source => aliasOf(source) === key);
			sources = correlated ? [correlated] : [];
		}
	}
	return { start, end, relations, qualifier, database, sources, ctes: [...scope.ctes.values()].map(cte => cte.name), symbol, relation };
}
