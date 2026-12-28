/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! SQLite has no column comment catalog. Use sqlite_schema for the original DDL,
//! PRAGMAs for keys, and dbstat for ordinary table B-tree statistics. No view or
//! virtual table is executed to obtain a count.

use super::details::{bounded, too_large, Description, MAX_TEXT};
use super::{domain_error, quote_identifier as quote};
use crate::error::RpcError;
use crate::sqlite::Database;
use sqlparser::dialect::SQLiteDialect;
use sqlparser::keywords::Keyword;
use sqlparser::tokenizer::{Token, Tokenizer};

pub(super) fn catalog_error(error: rusqlite::Error) -> RpcError {
	domain_error(error, "SQLite could not read the catalog")
}

impl Database {
	pub(super) fn catalog_details(
		&self,
		schema: &str,
		name: &str,
		table: bool,
		mut primary: Vec<(i64, String)>,
		description: &mut Description,
	) -> Result<(), RpcError> {
		let sql = format!(
			"SELECT sql FROM {}.sqlite_schema WHERE name=?1 AND type IN ('table','view')",
			quote(schema)
		);
		let ddl: String = self
			.connection()
			.query_row(&sql, [name], |r| r.get(0))
			.map_err(catalog_error)?;
		description.ddl("original", &ddl)?;
		if !table {
			return Ok(());
		}
		if !primary.is_empty() {
			primary.sort_by_key(|(rank, _)| *rank);
			let fields = primary
				.into_iter()
				.map(|(_, v)| v)
				.collect::<Vec<_>>()
				.join(", ");
			description.constraint("PRIMARY KEY", "primary", &format!("PRIMARY KEY ({fields})"))?;
		}
		checks(&ddl, description)?;
		self.catalog_indexes(schema, name, description)?;
		self.catalog_references(schema, name, description)?;
		self.catalog_stats(schema, name, description)
	}

	fn catalog_indexes(
		&self,
		schema: &str,
		table: &str,
		description: &mut Description,
	) -> Result<(), RpcError> {
		let sql = format!(
			"SELECT i.name, i.[unique], i.origin, m.sql
			 FROM pragma_index_list(?1,?2) AS i
			 LEFT JOIN {}.sqlite_schema AS m ON m.type='index' AND m.name=i.name
			 ORDER BY i.seq LIMIT 1025",
			quote(schema)
		);
		let mut stmt = self.connection().prepare(&sql).map_err(catalog_error)?;
		let mut rows = stmt.query([table, schema]).map_err(catalog_error)?;
		while let Some(row) = rows.next().map_err(catalog_error)? {
			let name: String = row.get(0).map_err(catalog_error)?;
			let unique: bool = row.get(1).map_err(catalog_error)?;
			let origin: String = row.get(2).map_err(catalog_error)?;
			if let Some(sql) = row.get::<_, Option<String>>(3).map_err(catalog_error)? {
				description.index(&name, unique, &sql)?;
			} else {
				// Internal indexes don't have CREATE INDEX text. Describe their keys
				// without including auxiliary columns from WITHOUT ROWID tables.
				let mut keys = self.connection().prepare(
					"SELECT name,[desc] FROM pragma_index_xinfo(?1,?2) WHERE key=1 ORDER BY seqno"
				).map_err(catalog_error)?;
				let mut names = keys.query([&name, schema]).map_err(catalog_error)?;
				let mut columns = Vec::new();
				while let Some(col) = names.next().map_err(catalog_error)? {
					let mut field = quote(&col.get::<_, String>(0).map_err(catalog_error)?);
					if col.get::<_, bool>(1).map_err(catalog_error)? {
						field.push_str(" DESC");
					}
					columns.push(field);
				}
				let kind = if origin == "pk" {
					"PRIMARY KEY"
				} else {
					"UNIQUE"
				};
				let definition = format!("{} ({})", kind, columns.join(", "));
				description.index(&name, unique, &definition)?;
				if origin == "u" {
					description.constraint(&name, "unique", &definition)?;
				}
			}
		}
		Ok(())
	}

	fn catalog_references(
		&self,
		schema: &str,
		table: &str,
		description: &mut Description,
	) -> Result<(), RpcError> {
		let mut stmt = self
			.connection()
			.prepare(
				"SELECT id, [table], [from], [to], on_update, on_delete
			 FROM pragma_foreign_key_list(?1,?2) ORDER BY id,seq LIMIT 4097",
			)
			.map_err(catalog_error)?;
		let mut rows = stmt.query([table, schema]).map_err(catalog_error)?;
		let mut key: Option<Reference> = None;
		let mut fields = 0;
		while let Some(row) = rows.next().map_err(catalog_error)? {
			fields += 1;
			if fields > 4096 {
				return Err(too_large());
			}
			let id: i64 = row.get(0).map_err(catalog_error)?;
			if key.as_ref().is_some_and(|prior| prior.id != id) {
				if let Some(prior) = key.take() {
					prior.record(description)?;
				}
			}
			let foreign = key.get_or_insert(Reference {
				id,
				table: row.get(1).map_err(catalog_error)?,
				source: Vec::new(),
				target: Vec::new(),
				update: row.get(4).map_err(catalog_error)?,
				delete: row.get(5).map_err(catalog_error)?,
			});
			foreign
				.source
				.push(quote(&row.get::<_, String>(2).map_err(catalog_error)?));
			if let Some(to) = row.get::<_, Option<String>>(3).map_err(catalog_error)? {
				foreign.target.push(quote(&to));
			}
		}
		if let Some(last) = key {
			last.record(description)?;
		}
		Ok(())
	}

	fn catalog_stats(
		&self,
		schema: &str,
		table: &str,
		description: &mut Description,
	) -> Result<(), RpcError> {
		let sql = format!("PRAGMA {}.table_list({})", quote(schema), quote(table));
		let mut stmt = self.connection().prepare(&sql).map_err(catalog_error)?;
		let mut rows = stmt.query([]).map_err(catalog_error)?;
		let Some(row) = rows.next().map_err(catalog_error)? else {
			return Ok(());
		};
		if row.get::<_, String>(2).map_err(catalog_error)? != "table" {
			return Ok(());
		}
		// In an ordinary rowid B-tree only leaves store records. WITHOUT ROWID
		// uses an index B-tree, where internal cells also store records.
		let without_rowid: bool = row.get(4).map_err(catalog_error)?;
		let (count, size): (Option<i64>, Option<i64>) = self.connection().query_row(
			"SELECT sum(CASE WHEN pagetype='leaf' OR (?3 AND pagetype='internal') THEN ncell ELSE 0 END),sum(pgsize)
			 FROM dbstat(?1) WHERE name=?2",rusqlite::params![schema,table,without_rowid],
			|r|Ok((r.get(0)?,r.get(1)?))
		).map_err(catalog_error)?;
		description.statistics(
			count.and_then(|n| n.try_into().ok()),
			false,
			size.and_then(|n| n.try_into().ok()),
		);
		Ok(())
	}
}

struct Reference {
	id: i64,
	table: String,
	source: Vec<String>,
	target: Vec<String>,
	update: String,
	delete: String,
}

impl Reference {
	fn record(self, description: &mut Description) -> Result<(), RpcError> {
		let columns = if self.target.is_empty() {
			String::new()
		} else {
			format!(" ({})", self.target.join(", "))
		};
		let definition = format!(
			"FOREIGN KEY ({}) REFERENCES {}{} ON UPDATE {} ON DELETE {}",
			self.source.join(", "),
			quote(&self.table),
			columns,
			self.update,
			self.delete
		);
		description.constraint(&format!("FK {}", self.id), "foreign", &definition)
	}
}

/// SQLite has no CHECK pragma. Read only balanced CHECK bodies in the original
/// definition, keeping comments and quoted text separate from syntax. A dialect
/// feature unknown to the tokenizer still leaves the full DDL available.
fn checks(ddl: &str, description: &mut Description) -> Result<(), RpcError> {
	let Ok(tokens) = Tokenizer::new(&SQLiteDialect {}, bounded(ddl, MAX_TEXT)?)
		.with_unescape(false)
		.tokenize()
	else {
		return Ok(());
	};
	let meaningful: Vec<_> = tokens
		.iter()
		.enumerate()
		.filter(|(_, t)| !matches!(t, Token::Whitespace(_)))
		.collect();
	let keyword = |t: &Token, expected: Keyword| matches!(t, Token::Word(w) if w.keyword==expected);
	let mut i = 0;
	while i + 1 < meaningful.len() {
		if !keyword(meaningful[i].1, Keyword::CHECK)
			|| !matches!(meaningful[i + 1].1, Token::LParen)
		{
			i += 1;
			continue;
		}
		let name = if i >= 2 && keyword(meaningful[i - 2].1, Keyword::CONSTRAINT) {
			match meaningful[i - 1].1 {
				Token::Word(word) => word.value.as_str(),
				_ => "CHECK",
			}
		} else {
			"CHECK"
		};
		let start = meaningful[i].0;
		let mut depth = 0;
		i += 1;
		while i < meaningful.len() {
			match meaningful[i].1 {
				Token::LParen => depth += 1,
				Token::RParen => depth -= 1,
				_ => {}
			}
			if depth == 0 {
				let body = tokens[start..=meaningful[i].0]
					.iter()
					.map(ToString::to_string)
					.collect::<String>();
				description.constraint(name, "check", &body)?;
				break;
			}
			i += 1;
		}
		i += 1;
	}
	Ok(())
}
