/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../../nls.js';
import type { NyalaSqlDialect } from './nyalaSqlStatements.js';
import { INyalaSqlToken, isSqlComment, nyalaLanguageLimit, scanNyalaSql } from './nyalaSqlTokens.js';

interface ISqlDiagnostic {
	readonly start: number;
	readonly end: number;
	readonly message: string;
}

const maxProblems = 64;
const nestingLimit = 32;
const joinModifier = /^(natural|inner|outer|left|right|full|cross)$/i;

function clauseStart(tokens: readonly INyalaSqlToken[], index: number): boolean {
	const word = tokens[index].raw;
	const prev = tokens[index - 1]?.raw;
	if (/^(from|where|having|limit|offset|union|except|intersect|returning|window|straight_join)$/i.test(word)) {
		return true;
	}
	if (/^(group|order)$/i.test(word)) {
		return /^by$/i.test(tokens[index + 1]?.raw ?? '');
	}
	if (/^select$/i.test(word)) {
		return prev === ')' || /^(union|intersect|except|all)$/i.test(prev);
	}
	if (joinModifier.test(prev)) {
		return false;
	}
	if (joinModifier.test(word)) {
		while (index < tokens.length && joinModifier.test(tokens[index].raw)) {
			index++;
		}
		return /^join$/i.test(tokens[index]?.raw ?? '');
	}
	return /^join$/i.test(word);
}

/**
 * Edit only gaps, keeping each original token byte-for-byte. Lex the whole
 * buffer before handling a range so a selection cannot turn quoted data into SQL.
 */
export function formatNyalaSql(sql: string, dialect: NyalaSqlDialect, indent: string, eol: string, start = 0, end = sql.length): string | undefined {
	const tokens = scanNyalaSql(sql, dialect);
	if (!tokens || start < 0 || start >= end || end > sql.length ||
		tokens.some(t => t.unclosed || (t.start < start && t.end > start) || (t.start < end && t.end > end))) {
		return undefined;
	}
	const selected = tokens.filter(t => t.start >= start && t.end <= end);
	if (!selected.length) {
		return undefined;
	}
	const stack: boolean[] = [];
	let depth = 0;
	let previous = selected[0];
	let result = sql.slice(start, previous.end);
	for (let i = 1; i < selected.length; i++) {
		const token = selected[i];
		const gap = sql.slice(previous.end, token.start);
		const opens = previous.raw === '(';
		const closes = token.raw === ')';
		const subquery = opens && /^(with|select|values)$/i.test(token.raw);
		if (opens) {
			if (stack.length >= nestingLimit) {
				return undefined;
			}
			stack.push(subquery);
			if (subquery) {
				depth++;
			}
		}
		const endQuery = closes && stack.pop();
		if (endQuery) {
			depth--;
		}
		const clause = (!stack.length || stack.at(-1)) && clauseStart(selected, i);
		let separator = gap;
		// Do not join adjacent quoted literals across a newline (PostgreSQL concatenation)
		// or move comments, parameter prefixes, compound operators and literal introducers.
		if (previous.kind === 'line' || (!isSqlComment(token) && (subquery || endQuery || clause || previous.raw === ';'))) {
			separator = eol + indent.repeat(depth);
		} else if (isSqlComment(token) || isSqlComment(previous) || (token.kind === 'literal' && previous.kind === 'literal')) {
			separator = gap;
		} else if (closes || opens || token.raw === ',' || token.raw === ';') {
			separator = '';
		} else if (previous.raw === ',' || gap || (/^select$/i.test(previous.raw) && token.raw === '*')) {
			separator = ' ';
		}
		result += separator + token.raw;
		if (result.length > nyalaLanguageLimit) {
			return undefined;
		}
		previous = token;
	}
	result += sql.slice(previous.end, end);
	const after = scanNyalaSql(sql.slice(0, start) + result + sql.slice(end), dialect);
	if (!after || after.length !== tokens.length || after.some((t, i) => t.raw !== tokens[i].raw || t.kind !== tokens[i].kind)) {
		return undefined;
	}
	return result;
}

/** Local structural diagnostics. Never executes SQL, fetches metadata or includes query text in a message. */
export function diagnoseNyalaSql(sql: string, dialect: NyalaSqlDialect): ISqlDiagnostic[] {
	const diagnostics: ISqlDiagnostic[] = [];
	const tokens = scanNyalaSql(sql, dialect)?.filter(t => !isSqlComment(t) || t.unclosed);
	if (!tokens) {
		return diagnostics;
	}
	const report = (token: INyalaSqlToken, message: string, length = token.raw.length) => {
		if (diagnostics.length < maxProblems) {
			diagnostics.push({ start: token.start, end: token.start + length, message });
		}
	};
	const stack: INyalaSqlToken[] = [];
	for (let i = 0; i < tokens.length && diagnostics.length < maxProblems; i++) {
		const token = tokens[i];
		const prev = tokens[i - 1];
		const raw = token.raw;
		const previous = prev?.raw ?? '';
		const end = !tokens[i + 1] || tokens[i + 1].raw === ';' || tokens[i + 1].raw === ')';
		if (token.unclosed) {
			if (token.kind === 'comment') {
				report(token, localize('nyala.diagnostics.comment', "Unclosed block comment."), 2);
			} else {
				report(token, localize('nyala.diagnostics.quote', "Unclosed quoted identifier or string."), 1);
			}
			continue;
		}
		if (raw === '(') {
			stack.push(token);
		} else if (raw === ')') {
			if (!stack.pop()) {
				report(token, localize('nyala.diagnostics.extraParen', "Unexpected closing parenthesis."));
			}
		} else if (raw === ';') {
			while (stack.length && diagnostics.length < maxProblems) {
				report(stack.pop()!, localize('nyala.diagnostics.openParen', "Missing closing parenthesis."));
			}
		} else if (raw === ',' && (/^(select|from|where|by|,|\()$/i.test(previous) || !previous)) {
			report(token, localize('nyala.diagnostics.beforeComma', "Expected an expression before the comma."));
		} else if ((/^from$/i.test(raw) && (previous === ',' || (dialect !== 'postgresql' && /^select$/i.test(previous)))) ||
			(/^(from|join|straight_join)$/i.test(previous) && /^(where|on|using|having|order|group|join|limit)$/i.test(raw))) {
			report(token, localize('nyala.diagnostics.missing', "Expected an expression or table before this clause."));
		} else if (end && /^(select|from|join|where|having|union|intersect|except|limit|offset|as|on|and|or|by|,|\+|-|\/|=)$/i.test(raw)) {
			report(token, localize('nyala.diagnostics.incomplete', "Expected a value or expression after this token."));
		} else if ((!previous || previous === ';') && /^(selec|selct|selcet|slect)$/i.test(raw)) {
			report(token, localize('nyala.diagnostics.select', "Did you mean SELECT?"));
		}
	}
	while (stack.length && diagnostics.length < maxProblems) {
		report(stack.pop()!, localize('nyala.diagnostics.openParen', "Missing closing parenthesis."));
	}
	return diagnostics;
}
