/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Splits a SQL script into statements for the query editor (N-203). The runtime has its own
// parser, but the workbench has to know *which* statement the cursor is in before it can send one,
// and it must never guess: a wrong split either runs half a trigger or refuses to run anything.
//
// PostgreSQL uses dollar-quoted and escape strings and nested comments.
// MySQL uses backslash escapes, backtick identifiers and hash comments. Executable comments
// and nested block comments are ambiguous in this dialect and cannot be split safely.
// The scanner is deliberately conservative. It understands the lexical layer SQLite accepts --
// single-quoted strings with '' escapes, double-quoted and bracketed and backtick identifiers,
// `--` and block comments -- and the one structural rule that matters for splitting: the body of a
// `CREATE TRIGGER ... BEGIN ... END` may contain semicolons that do not end the statement.
//
// Anything it cannot prove it ended (an unterminated string, comment or trigger body) is reported
// as a failure instead of a list of statements, so the caller can refuse rather than execute a
// fragment of the user's SQL.

export type NyalaSqlDialect = 'sqlite' | 'postgresql' | 'mysql';

export interface INyalaSqlStatement {
	/** Offset of the first character of the statement, including leading whitespace and comments. */
	readonly start: number;
	/** Offset just past the last non-whitespace character. */
	readonly end: number;
	/** The statement text with surrounding whitespace trimmed; comments inside it are kept. */
	readonly text: string;
}

export type NyalaSqlSplitResult =
	| { readonly ok: true; readonly statements: readonly INyalaSqlStatement[] }
	| { readonly ok: false; readonly reason: string };

/**
 * Splits `sql` on top-level semicolons. Empty fragments (whitespace, comments, consecutive `;`)
 * are dropped: they are not statements, and the runtime refuses a text with no statement anyway.
 */
export function splitSqlStatements(sql: string, dialect: NyalaSqlDialect = 'sqlite', onParameter?: (position?: number) => void): NyalaSqlSplitResult {
	const statements: INyalaSqlStatement[] = [];
	const length = sql.length;
	let start = 0;
	let index = 0;
	/** Nesting of `BEGIN ... END` bodies opened by `CREATE TRIGGER`; 0 means top level. */
	let triggerDepth = 0;
	/** Nesting of `CASE ... END`, which uses the same word but does not open a statement body. */
	let caseDepth = 0;
	let triggerSeen = false;
	let hasCode = false;
	const postgres = dialect === 'postgresql';
	const mysql = dialect === 'mysql';
	const dollarQuote = /\$(?:[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_\u0080-\uFFFF]*)?\$/y;

	const push = (from: number, to: number): void => {
		if (!hasCode) {
			return;
		}
		hasCode = false;
		const raw = sql.slice(from, to);
		const trimmed = raw.trim();
		const leading = raw.length - raw.trimStart().length;
		const trailing = raw.length - raw.trimEnd().length;
		statements.push({ start: from + leading, end: to - trailing, text: trimmed });
	};

	while (index < length) {
		const char = sql[index];

		if (/\s/.test(char)) {
			index++;
			continue;
		}
		const dashComment = char === '-' && sql[index + 1] === '-' && (!mysql || index + 2 === length || sql.charCodeAt(index + 2) <= 32);
		if (dashComment || (mysql && char === '#')) {
			index += dashComment ? 2 : 1;
			while (index < length && sql[index] !== '\n' && (dialect === 'sqlite' || sql[index] !== '\r')) {
				index++;
			}
			continue;
		}
		if (char === '/' && sql[index + 1] === '*') {
			index += 2;
			if (mysql && (sql[index] === '!' || sql[index] === '+' || (sql[index]?.toUpperCase() === 'M' && sql[index + 1] === '!'))) {
				return { ok: false, reason: 'an executable comment or hint was found' };
			}
			let depth = 1;
			while (index < length && depth > 0) {
				if (dialect !== 'sqlite' && sql[index] === '/' && sql[index + 1] === '*') {
					if (mysql) {
						return { ok: false, reason: 'a nested block comment was found' };
					}
					depth++;
					index += 2;
				} else if (sql[index] === '*' && sql[index + 1] === '/') {
					depth--;
					index += 2;
				} else {
					index++;
				}
			}
			if (depth > 0) {
				return { ok: false, reason: 'an unterminated block comment was found' };
			}
			continue;
		}

		hasCode ||= char !== ';';
		// Identifiers are consumed in full below, including embedded dollar signs.
		if (postgres && char === '$') {
			dollarQuote.lastIndex = index;
			const tag = dollarQuote.exec(sql)?.[0];
			if (tag) {
				const close = sql.indexOf(tag, index + tag.length);
				if (close === -1) {
					return { ok: false, reason: 'an unterminated dollar quote was found' };
				}
				index = close + tag.length;
				continue;
			}
		}
		if (onParameter) {
			if (postgres && char === '$' && /[0-9]/.test(sql.charAt(index + 1))) {
				const from = ++index;
				while (/[0-9]/.test(sql.charAt(index))) {
					index++;
				}
				onParameter(Number(sql.slice(from, index)));
				continue;
			}
			if (!postgres && char === '?') {
				onParameter(/[0-9]/.test(sql.charAt(index + 1)) ? 0 : undefined);
			}
		}
		const escapeString = postgres && (char === 'E' || char === 'e') && sql[index + 1] === '\'';
		if (char === '\'' || escapeString) {
			const end = skipQuoted(sql, escapeString ? index + 1 : index, '\'', escapeString || mysql);
			if (end === -1) {
				return { ok: false, reason: 'an unterminated string literal was found' };
			}
			index = end;
			continue;
		}
		if (char === '"') {
			const end = skipQuoted(sql, index, '"', mysql);
			if (end === -1) {
				return { ok: false, reason: 'an unterminated quoted identifier was found' };
			}
			index = end;
			continue;
		}
		if (!postgres && char === '`') {
			const end = skipQuoted(sql, index, '`');
			if (end === -1) {
				return { ok: false, reason: 'an unterminated quoted identifier was found' };
			}
			index = end;
			continue;
		}
		if (dialect === 'sqlite' && char === '[') {
			const close = sql.indexOf(']', index + 1);
			if (close === -1) {
				return { ok: false, reason: 'an unterminated bracketed identifier was found' };
			}
			index = close + 1;
			continue;
		}

		// Words that change the nesting: CREATE TRIGGER opens a body at its BEGIN, CASE opens a
		// block that also ends in END, and END closes whichever is innermost.
		if (postgres && /[A-Za-z_\u0080-\uFFFF]/.test(char)) {
			index++;
			while (index < length && /[A-Za-z0-9_$\u0080-\uFFFF]/.test(sql[index])) {
				index++;
			}
			continue;
		}
		if (dialect === 'sqlite' && isWordStart(char)) {
			const wordEnd = readWord(sql, index);
			const word = sql.slice(index, wordEnd).toUpperCase();
			if (word === 'TRIGGER') {
				triggerSeen = true;
			} else if (word === 'BEGIN' && triggerSeen && triggerDepth === 0 && caseDepth === 0) {
				triggerDepth = 1;
			} else if (word === 'CASE') {
				caseDepth++;
			} else if (word === 'END') {
				if (caseDepth > 0) {
					caseDepth--;
				} else if (triggerDepth > 0) {
					triggerDepth--;
					// The trigger's own trailing `;` still follows; it is a top-level separator.
				}
			}
			index = wordEnd;
			continue;
		}

		if (char === ';' && triggerDepth === 0 && caseDepth === 0) {
			// The terminator stays with the statement it ends: what the user selected is what runs.
			push(start, index + 1);
			index++;
			start = index;
			triggerSeen = false;
			continue;
		}

		index++;
	}

	if (triggerDepth > 0 || caseDepth > 0) {
		return { ok: false, reason: 'a trigger or CASE block is not closed' };
	}

	push(start, length);
	return { ok: true, statements };
}

/** Require contiguous PostgreSQL ordinals and anonymous markers for SQLite and MySQL. */
export function countParameters(sql: string, dialect: NyalaSqlDialect, mode: 'read' | 'write' = 'read'): number | undefined {
	const indexes = new Set<number>();
	let invalid = false;
	const scan = splitSqlStatements(sql, dialect, position => {
		const next = position ?? indexes.size + 1;
		if (next < 1 || next > 64 || (mode === 'write' && next !== indexes.size + 1)) {
			invalid = true;
		} else {
			indexes.add(next);
		}
	});
	return scan.ok && scan.statements.length === 1 && !invalid && Math.max(0, ...indexes) === indexes.size ? indexes.size : undefined;
}

/**
 * The statement the cursor is in, or the one just before it when the cursor sits between
 * statements. `undefined` means there is nothing reliable to run there.
 */
export function statementAt(sql: string, offset: number, dialect: NyalaSqlDialect = 'sqlite'): { readonly ok: true; readonly statement: INyalaSqlStatement | undefined } | { readonly ok: false; readonly reason: string } {
	const split = splitSqlStatements(sql, dialect);
	if (!split.ok) {
		return split;
	}
	const statements = split.statements;
	if (statements.length === 0) {
		return { ok: true, statement: undefined };
	}
	const clamped = Math.max(0, Math.min(offset, sql.length));
	// A cursor inside a statement (or right on its terminating semicolon) selects that statement.
	for (const statement of statements) {
		if (clamped >= statement.start && clamped <= statement.end) {
			return { ok: true, statement };
		}
	}
	// A cursor in the gap before a statement is usually at the end of the previous one; taking the
	// previous statement matches what a user expects after typing a semicolon and pressing the key.
	let previous: INyalaSqlStatement | undefined;
	for (const statement of statements) {
		if (statement.end < clamped) {
			previous = statement;
			continue;
		}
		return { ok: true, statement: previous ?? statement };
	}
	return { ok: true, statement: previous };
}

/** How many statements a text holds; `undefined` when it cannot be split reliably. */
export function countStatements(sql: string, dialect: NyalaSqlDialect = 'sqlite'): number | undefined {
	const split = splitSqlStatements(sql, dialect);
	return split.ok ? split.statements.length : undefined;
}

/**
 * Advances past a quoted region that starts at `open`, where `quote` both opens and closes it and
 * a doubled `quote` stands for itself. Returns the offset past the closing character, or -1 when
 * the region never closes.
 */
function skipQuoted(sql: string, open: number, quote: string, escapeBackslash = false): number {
	let index = open + 1;
	while (index < sql.length) {
		if (escapeBackslash && sql[index] === '\\') {
			index += 2;
			continue;
		}
		if (sql[index] === quote) {
			if (sql[index + 1] === quote) {
				index += 2;
				continue;
			}
			return index + 1;
		}
		index++;
	}
	return -1;
}

function isWordStart(char: string | undefined): boolean {
	return !!char && /[A-Za-z_]/.test(char);
}

function readWord(sql: string, start: number): number {
	let index = start;
	while (index < sql.length && /[A-Za-z0-9_$]/.test(sql[index])) {
		index++;
	}
	return index;
}
