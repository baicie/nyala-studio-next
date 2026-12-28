/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { NyalaSqlDialect } from './nyalaSqlStatements.js';

export const nyalaLanguageLimit = 128 * 1024;
const tokenLimit = 32 * 1024;

export interface INyalaSqlToken {
	readonly start: number;
	readonly end: number;
	readonly raw: string;
	readonly kind: 'word' | 'identifier' | 'literal' | 'parameter' | 'line' | 'comment' | 'symbol';
	readonly name?: string;
	readonly unclosed?: boolean;
}

/**
 * A bounded, lossless lexer for editing, including incomplete SQL. Never used to
 * split executable statements or decide whether SQL is safe to execute.
 */
export function scanNyalaSql(text: string, dialect: NyalaSqlDialect): INyalaSqlToken[] | undefined {
	if (text.length > nyalaLanguageLimit) {
		return undefined;
	}
	const mysql = dialect === 'mysql';
	const pg = dialect === 'postgresql';
	const words = /[\w$\u0080-\uFFFF]+/y;
	const parameter = pg ? /\$\d+/y : mysql ? /\?|@@?[\w$.\u0080-\uFFFF]+/y : /\?\d*|[:@$][\w$\u0080-\uFFFF]+(?:::[\w$\u0080-\uFFFF]+)*(?:\([^\s)]*\))?/y;
	const dollarQuote = /\$(?:[A-Za-z_\u0080-\uFFFF][\w\u0080-\uFFFF]*)?\$/y;
	const tokens: INyalaSqlToken[] = [];
	for (let i = 0; i < text.length;) {
		const char = text[i];
		if (/\s/.test(char)) {
			i++;
			continue;
		}
		if (tokens.length >= tokenLimit) {
			return undefined;
		}
		const start = i;
		let kind: INyalaSqlToken['kind'] = 'symbol';
		let name: string | undefined;
		let unclosed = false;
		words.lastIndex = dollarQuote.lastIndex = parameter.lastIndex = i;
		const dollar = pg && char === '$' && dollarQuote.exec(text)?.[0];
		const escaped = pg && (char === 'e' || char === 'E') && text[i + 1] === '\'';
		if ((mysql && char === '#') || (text.startsWith('--', i) && (!mysql || i + 2 === text.length || /[\x00-\x20]/.test(text[i + 2])))) {
			kind = 'line';
			while (i < text.length && text[i] !== '\n' && (dialect === 'sqlite' || text[i] !== '\r')) {
				i++;
			}
		} else if (text.startsWith('/*', i)) {
			kind = 'comment';
			i += 2;
			let depth = 1;
			while (i < text.length && depth > 0) {
				if (pg && text.startsWith('/*', i)) {
					depth++;
					i += 2;
				} else if (text.startsWith('*/', i)) {
					depth--;
					i += 2;
				} else {
					i++;
				}
			}
			unclosed = depth > 0;
		} else if (dollar) {
			kind = 'literal';
			const close = text.indexOf(dollar, i + dollar.length);
			unclosed = close < 0;
			i = unclosed ? text.length : close + dollar.length;
		} else if (parameter.test(text)) {
			// Keep a keyword-shaped parameter such as :offset or @limit indivisible.
			kind = 'parameter';
			i = parameter.lastIndex;
		} else if (escaped || char === '\'' || char === '"' || (!pg && char === '`') || (dialect === 'sqlite' && char === '[')) {
			const delimiter = escaped ? '\'' : char === '[' ? ']' : char;
			kind = !escaped && (char === '`' || char === '[' || (!mysql && char === '"')) ? 'identifier' : 'literal';
			i += escaped ? 2 : 1;
			unclosed = true;
			while (i < text.length) {
				const current = text[i++];
				if (current === '\\' && (escaped || (mysql && kind === 'literal')) && i < text.length) {
					i++;
				} else if (current === delimiter) {
					if (char !== '[' && text[i] === delimiter) {
						i++;
					} else {
						unclosed = false;
						break;
					}
				}
			}
			if (!unclosed && kind === 'identifier') {
				name = text.slice(start + 1, i - 1).replaceAll(delimiter + delimiter, delimiter);
			}
		} else if (words.test(text)) {
			i = words.lastIndex;
			const word = text.slice(start, i);
			if (mysql ? /[A-Za-z_$\u0080-\uFFFF]/.test(word) : /^[A-Za-z_\u0080-\uFFFF]/.test(word)) {
				kind = 'word';
				name = pg ? word.toLowerCase() : word;
			}
		} else {
			i++;
		}
		tokens.push({ start, end: i, raw: text.slice(start, i), kind, name, unclosed });
	}
	return tokens;
}

export function isSqlComment(token: INyalaSqlToken): boolean {
	return token.kind === 'comment' || token.kind === 'line';
}
