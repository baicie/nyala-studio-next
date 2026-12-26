/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { StringSHA1 } from '../../../../../base/common/hash.js';
import type { NyalaSqlDialect } from './nyalaSqlStatements.js';

const maxTextLength = 2048;
const keywords = new Set((
	'SELECT WITH AS RECURSIVE DISTINCT ALL FROM JOIN NATURAL LEFT RIGHT FULL INNER OUTER ON CROSS USING WHERE AND OR NOT IS IN LIKE ILIKE GLOB BETWEEN EXISTS ' +
	'GROUP ORDER BY ASC DESC LIMIT OFFSET HAVING UNION INTERSECT EXCEPT CASE WHEN THEN ELSE END CAST COLLATE OVER PARTITION WINDOW FILTER NULLS FIRST LAST ' +
	'FETCH NEXT ONLY ROWS RANGE UNBOUNDED PRECEDING FOLLOWING CURRENT ROW VALUES ESCAPE MATERIALIZED'
).split(' '));

/** A conservative history grammar. Unknown commands and credential-bearing contexts have no preview. */
const unsafeWords = new Set((
	'ALTER ANALYZE ATTACH BEGIN CALL COMMIT COPY CREATE DECLARE DELETE DETACH DROP EXEC EXECUTE EXPLAIN GRANT IDENTIFIED INSERT INTO LOAD MERGE PRAGMA ' +
	'REPLACE REVOKE ROLLBACK SAVEPOINT SET SHOW TRUNCATE UPDATE USE VACUUM SET_CONFIG CURRENT_SETTING DBLINK JDBC DSN BEARER AUTHORIZATION BASIC JWT OAUTH'
).split(' '));
const connectionField = /^(?:host|hostname|server|port|database|dbname|user|username|uid|login|sslmode|sslkey|key)$/i;
const beforeSignedLiteral = new Set(['SELECT', 'WHEN', 'THEN', 'ELSE', 'LIMIT', 'OFFSET', 'BETWEEN', 'AND', 'OR', '(', ',', '=', '<', '>', '<=', '>=', '!=', '<>', '+', '-', '*', '/', '%']);
const credential = /password|passwd|passphrase|secret|token|credential|api_?key|access_?key|private_?key|^(?:pwd|pass|auth|sk|pk|xox[baprs])$|^(?:gh[pousr]_|github_pat_|sk_|pk_live_|AKIA|ASIA[A-Z0-9]|AIza|eyJ)/i;

/** Consume a complete token or discard the entire preview. A fragment after an ambiguous quote can itself be a secret. */
function quotedEnd(sql: string, start: number, driver: NyalaSqlDialect, escape: boolean): number {
	const close = sql[start] === '[' ? ']' : sql[start];
	for (let i = start + 1; i < sql.length; i++) {
		if (sql[i] === close) {
			if (close !== ']' && sql[i + 1] === close) {
				i++;
			} else {
				return i + 1;
			}
		} else if (sql[i] === '\\') {
			if (escape) {
				i++;
			} else if (driver === 'postgresql' && close === '\'') {
				// Plain strings depend on standard_conforming_strings. Only E strings opt in explicitly.
				return -1;
			}
		}
	}
	return -1;
}

/** Only PostgreSQL nests block comments. MySQL may execute the contents of special comments. */
function commentEnd(sql: string, index: number, driver: NyalaSqlDialect): number {
	if (driver === 'mysql' && (sql[index] === '!' || sql[index] === '+' || sql.slice(index, index + 2).toUpperCase() === 'M!')) {
		return -1;
	}
	let depth = 1;
	while (index < sql.length) {
		if (sql.startsWith('/*', index)) {
			if (driver !== 'postgresql') {
				return -1;
			}
			depth++;
			index += 2;
		} else if (sql.startsWith('*/', index)) {
			index += 2;
			if (--depth === 0) {
				return index;
			}
		} else {
			index++;
		}
	}
	return -1;
}

/** Format only accepted tokens. Never preserve the gaps between tokens or truncate a preview. */
function format(tokens: readonly string[]): string | undefined {
	let text = '';
	let previous = '';
	for (const token of tokens) {
		const call = token === '(' && !keywords.has(previous) && /^[a-z_]/i.test(previous);
		if (text && !call && !['(', '.', '::'].includes(previous) && ![')', ',', '.', '::'].includes(token)) {
			text += ' ';
		}
		text += token;
		if (text.length > maxTextLength) {
			return undefined;
		}
		previous = token;
	}
	return text;
}

/** Emit one searchable SELECT shape for display only. Only plain identifiers survive verbatim. */
function structure(sql: string, driver: NyalaSqlDialect): string | undefined {
	if (!sql || sql.length > 64 * 1024 || sql.includes('\0')) {
		return undefined;
	}
	const postgres = driver === 'postgresql';
	const mysql = driver === 'mysql';
	const sqlite = driver === 'sqlite';
	const tokens: string[] = [];
	const word = /[A-Za-z_][A-Za-z0-9_]*/y;
	const number = /(?:0x[\da-f_]+|0b[01_]+|0o[0-7_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:e[+-]?\d[\d_]*)?)/iy;
	const prefix = /(?:[ebxn]|u&|_[a-z0-9_]+)(?=['"])/iy;
	const tag = /\$(?:[a-z_\u0080-\uffff][\w\u0080-\uffff]{0,63})?\$/iy;
	const binding = mysql ? /@@?[\w.]+|\?/y : postgres ? /\$\d+|\?/y : /[:@$]\w+|\?\d*/y;
	const operator = /->>|->|#>>|#>|#-|::|<>|!=|<=|>=|\|\||&&|<<|>>|[=+*/%<>&|~^#(),.-]/y;
	let depth = 0;
	let selected = false;
	let ended = false;
	let index = 0;
	while (index < sql.length) {
		const char = sql[index];
		if (/[ \t\r\n\f]/.test(char)) {
			index++;
			continue;
		}
		if (sql.startsWith('--', index) || (mysql && char === '#')) {
			if (mysql && char === '-' && index + 2 < sql.length && !/[ \t\n\r\f]/.test(sql[index + 2])) {
				return undefined;
			}
			while (index < sql.length && sql[index] !== '\n' && !(postgres && sql[index] === '\r')) {
				index++;
			}
			continue;
		}
		if (sql.startsWith('/*', index)) {
			index = commentEnd(sql, index + 2, driver);
			if (index < 0) {
				return undefined;
			}
			continue;
		}
		if (ended || tokens.length > maxTextLength || sql.startsWith('*/', index) || sql.startsWith('://', index)) {
			return undefined;
		}
		if (char === ';') {
			ended = true;
			index++;
			continue;
		}

		prefix.lastIndex = tag.lastIndex = binding.lastIndex = word.lastIndex = number.lastIndex = operator.lastIndex = index;
		const introducer = prefix.exec(sql)?.[0].toUpperCase();
		if (introducer) {
			if ((!postgres && (introducer === 'E' || introducer === 'U&')) || (!mysql && introducer.startsWith('_'))) {
				return undefined;
			}
			index += introducer.length;
		}
		const quote = sql[index];
		if (quote === '\'' || quote === '"' || (!postgres && quote === '`') || (sqlite && quote === '[')) {
			index = quotedEnd(sql, index, driver, (mysql && quote !== '`') || introducer === 'E');
			if (index < 0 || /[\w$]/.test(sql[index] ?? '')) {
				return undefined;
			}
			tokens.push('?');
			continue;
		}
		const delimiter = postgres && char === '$' && tag.exec(sql)?.[0];
		if (delimiter) {
			const close = sql.indexOf(delimiter, index + delimiter.length);
			if (close < 0) {
				return undefined;
			}
			index = close + delimiter.length;
			tokens.push('?');
			continue;
		}
		const parameter = binding.exec(sql)?.[0];
		if (parameter) {
			if (/[\w$]/.test(sql[index - 1] ?? '') && char !== '?') {
				return undefined;
			}
			index += parameter.length;
			// SQLite also accepts Tcl-style $name::suffix(value) bindings.
			if (/[\w$]/.test(sql[index] ?? '') || (sqlite && (sql.startsWith('::', index) || sql[index] === '('))) {
				return undefined;
			}
			tokens.push('?');
			continue;
		}
		const literal = number.exec(sql)?.[0];
		if (literal) {
			index += literal.length;
			if (/[\w$]/.test(sql[index] ?? '')) {
				return undefined;
			}
			if ((tokens.at(-1) === '-' || tokens.at(-1) === '+') && beforeSignedLiteral.has(tokens.at(-2) ?? '')) {
				tokens.pop();
			}
			tokens.push('?');
			continue;
		}
		const name = word.exec(sql)?.[0];
		if (name) {
			index += name.length;
			const upper = name.toUpperCase();
			if (name.length > 64 || sql[index] === '$' || unsafeWords.has(upper) || credential.test(name)) {
				return undefined;
			}
			if (tokens.at(-1) === '=' && connectionField.test(tokens.at(-2) ?? '')) {
				return undefined;
			}
			if (depth === 0 && upper === 'SELECT') {
				if (selected && !['UNION', 'ALL', 'INTERSECT', 'EXCEPT'].includes(tokens.at(-1) ?? '')) {
					return undefined;
				}
				selected = true;
			}
			tokens.push(['TRUE', 'FALSE', 'NULL'].includes(upper) ? '?' : keywords.has(upper) ? upper : name);
			continue;
		}
		const symbol = operator.exec(sql)?.[0];
		if (!symbol || (!postgres && (symbol === '::' || char === '#'))) {
			return undefined;
		}
		index += symbol.length;
		if (symbol === '%' && (sql[index] === '(' || sql[index] === 's')) {
			return undefined;
		}
		if (symbol === '#' && !/^[ \t\r\n]*[\d?'(]/.test(sql.slice(index))) {
			return undefined;
		}
		if (symbol === '(') {
			depth++;
		} else if (symbol === ')' && --depth < 0) {
			return undefined;
		}
		tokens.push(symbol);
	}
	if (!selected || depth || tokens.length < 2 || !['SELECT', 'WITH'].includes(tokens[0])) {
		return undefined;
	}
	return format(tokens);
}

/** A stable grouping key over the redacted text only. This is not an authenticity check. */
export function historySql(sql: string, driver: NyalaSqlDialect): { readonly text: string; readonly fingerprint: string } | undefined {
	const text = structure(sql, driver);
	if (!text) {
		return undefined;
	}
	const hash = new StringSHA1();
	hash.update(text);
	return { text, fingerprint: hash.digest() };
}

/** Canonical previews retain no dialect-specific quoting. Revalidate the shape even if the digest matches. */
export function isHistorySql(text: string, fingerprint: string): boolean {
	if (typeof text !== 'string' || text.length > maxTextLength || typeof fingerprint !== 'string' || fingerprint.length !== 40) {
		return false;
	}
	const checked = historySql(text, 'postgresql');
	return checked?.text === text && checked.fingerprint === fingerprint;
}
