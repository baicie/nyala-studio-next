/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! The SQL parser treats every -- as a comment and ignores executable block
//! comments. Refuse ambiguous tokens before parsing. Connection startup pins
//! the matching non-ANSI, backslash-escaping string dialect.
pub(crate) fn ordinary_sql(sql: &str) -> bool {
	let bytes = sql.as_bytes();
	let mut i = 0;
	while i < bytes.len() {
		let rest = &bytes[i..];
		match bytes[i] {
			quote @ (b'\'' | b'"' | b'`') => {
				i += 1;
				loop {
					let Some(&c) = bytes.get(i) else {
						return false;
					};
					i += 1;
					if c == quote {
						if bytes.get(i) == Some(&quote) {
							i += 1;
						} else {
							break;
						}
					} else if quote != b'`' && c == b'\\' {
						i += 1;
					}
				}
			}
			b'#' | b'-' if rest[0] == b'#' || rest.starts_with(b"--") => {
				if rest[0] == b'-' && !rest.get(2).is_some_and(u8::is_ascii_whitespace) {
					return false;
				}
				i += rest
					.iter()
					.position(|c| matches!(c, b'\r' | b'\n'))
					.unwrap_or(rest.len());
			}
			b'/' if rest.starts_with(b"/*") => {
				if rest.starts_with(b"/*!")
					|| rest.starts_with(b"/*+")
					|| rest
						.get(..4)
						.is_some_and(|s| s.eq_ignore_ascii_case(b"/*M!"))
				{
					return false;
				}
				let Some(end) = rest[2..].windows(2).position(|c| c == b"*/") else {
					return false;
				};
				if rest[2..end + 2].windows(2).any(|c| c == b"/*") {
					return false;
				}
				i += end + 4;
			}
			b'@' | b'\\' => return false,
			b':' if rest.starts_with(b":=") => return false,
			c if c.is_ascii_alphabetic() || c == b'_' => {
				let start = i;
				while bytes
					.get(i)
					.is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_')
				{
					i += 1;
				}
				let word = &bytes[start..i];
				if [
					"INTO",
					"OUTFILE",
					"DUMPFILE",
					"LOCK",
					"PROCEDURE",
					"SQL_CALC_FOUND_ROWS",
				]
				.iter()
				.any(|s| word.eq_ignore_ascii_case(s.as_bytes()))
				{
					return false;
				}
			}
			_ => i += 1,
		}
	}
	true
}
