/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Unlike the execution splitter, completion must tolerate unfinished SQL and look
// *past* the cursor for FROM aliases. Only simple relation references are resolved.
interface IToken {
	readonly start: number;
	readonly raw: string;
	readonly name?: string;
}

export interface INyalaCompletionSource {
	readonly schema?: string;
	readonly name: string;
	readonly alias: string;
}

export interface INyalaSqlCompletion {
	readonly start: number;
	readonly end: number;
	readonly relations: boolean;
	readonly qualifier?: string;
	readonly sources: readonly INyalaCompletionSource[];
}

/** Scan only through the current statement. Never return a context inside a comment or quote. */
function statementTokens(sql: string, offset: number): IToken[] | undefined {
	const tokens: IToken[] = [];
	const scan = /--|\/\*|[Ee]'|\$(?:[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$|[A-Za-z_\u0080-\uFFFF][\w$\u0080-\uFFFF]*|\S/g;
	for (let match; (match = scan.exec(sql));) {
		const start = match.index;
		let raw = match[0];
		if (raw === ';') {
			if (start >= offset) {
				break;
			}
			tokens.length = 0;
			continue;
		}
		const comment = raw === '--' || raw === '/*';
		let end = scan.lastIndex;
		let closed = true;
		if (raw === '--') {
			while (end < sql.length && sql[end] !== '\n' && sql[end] !== '\r') {
				end++;
			}
			closed = false; // The insertion point just before the newline is still in the comment.
		} else if (raw === '/*') {
			let depth = 1;
			while (end < sql.length && depth) {
				if (sql.startsWith('/*', end)) {
					depth++;
					end += 2;
				} else if (sql.startsWith('*/', end)) {
					depth--;
					end += 2;
				} else {
					end++;
				}
			}
			closed = !depth;
		} else if (raw.startsWith('$') && raw.length >= 2) {
			const close = sql.indexOf(raw, end);
			closed = close >= 0;
			end = closed ? close + raw.length : sql.length;
		} else if (raw === '"' || raw.endsWith('\'') || raw === '`' || raw === '[') {
			const delimiter = raw === '[' ? ']' : raw.at(-1)!;
			closed = false;
			while (end < sql.length) {
				const char = sql[end++];
				if (raw.length === 2 && char === '\\') {
					end++;
				} else if (char === delimiter) {
					if (sql[end] !== delimiter) {
						closed = true;
						break;
					}
					end++;
				}
			}
		} else {
			const name = /^[A-Za-z_\u0080-\uFFFF]/.test(raw) ? raw.toLowerCase() : undefined;
			tokens.push({ start, raw, name });
			continue;
		}
		if (start < offset && (offset < end || (!closed && offset === end))) {
			return undefined;
		}
		scan.lastIndex = end;
		if (!comment) {
			raw = sql.slice(start, end);
			const name = raw[0] === '"' && closed ? raw.slice(1, -1).replaceAll('""', '"') : undefined;
			tokens.push({ start, raw, name });
		}
	}
	return tokens;
}

// Each parenthesized SELECT owns a scope. Expressions such as COUNT(t.) retain
// their enclosing query's aliases. A subquery is never a candidate table name.
function queryAt(tokens: IToken[], offset: number): IToken[] {
	const stack: IToken[][] = [[]];
	let query = stack[0];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token.raw === ')' && stack.length > 1) {
			stack.pop();
		}
		const scope = stack.at(-1)!;
		scope.push(token);
		if (token.raw === '(') {
			stack.push(tokens[i + 1]?.name === 'select' || tokens[i + 1]?.name === 'with' ? [] : scope);
		}
		if (token.start < offset) {
			query = stack.at(-1)!;
		}
	}
	return query;
}

const clauses = new Set(['select', 'from', 'as', 'join', 'inner', 'left', 'right', 'full', 'outer', 'cross', 'natural', 'on', 'using', 'where', 'group', 'order', 'having', 'offset', 'limit', 'union', 'intersect', 'except', 'window', 'fetch', 'for']);

function identifier(token: IToken | undefined): string | undefined {
	return token?.name && (token.raw.startsWith('"') || !clauses.has(token.name)) ? token.name : undefined;
}

function relationSources(tokens: IToken[]): INyalaCompletionSource[] {
	const sources: INyalaCompletionSource[] = [];
	let depth = 0;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (token.raw === '(') {
			depth++;
		} else if (token.raw === ')') {
			depth--;
		}
		if (depth || !/^(from|join)$/i.test(token.raw)) {
			continue;
		}
		let j = i + 1;
		let schema: string | undefined;
		if (tokens[j + 1]?.raw === '.') {
			schema = identifier(tokens[j]);
			j += 2;
		}
		const name = identifier(tokens[j]);
		if (!name || tokens[j + 1]?.raw === '(' || tokens[j + 1]?.raw === '.') {
			continue;
		}
		const alias = identifier(tokens[j + (tokens[j + 1]?.raw.toLowerCase() === 'as' ? 2 : 1)]) ?? name;
		sources.push({ schema, name, alias });
	}
	return sources;
}

export function nyalaSqlCompletion(sql: string, offset: number): INyalaSqlCompletion | undefined {
	const statement = statementTokens(sql, offset);
	if (!statement) {
		return undefined;
	}
	const tokens = queryAt(statement, offset);
	const editing = tokens.find(token => token.name && token.raw[0] !== '"' && token.start <= offset && token.start + token.raw.length >= offset);
	const start = editing?.start ?? offset;
	const end = editing ? start + editing.raw.length : offset;
	const before = tokens.filter(token => token.start < start);
	const qualified = before.at(-1)?.raw === '.';
	const qualifier = qualified ? identifier(before.at(-2)) : undefined;
	if (qualified && !qualifier) {
		return undefined;
	}
	const relations = /^(from|join)$/i.test(before.at(qualified ? -3 : -1)?.raw ?? '');
	const sources = relations ? [] : relationSources(tokens);
	return { start, end, relations, qualifier, sources: qualifier ? sources.filter(source => source.alias === qualifier) : sources };
}
