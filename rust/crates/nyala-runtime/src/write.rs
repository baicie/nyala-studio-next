/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! One deliberately small write grammar for all three drivers. Tokenize with the
//! driver dialect, consume every token and emit fresh SQL. Never splice the submitted
//! SQL or a bound value into a control command. This also avoids differences between
//! server and parser treatment of executable comments, escapes and identifiers.

use crate::binding::{self, Binding};
use crate::error::{ErrorKind, RpcError};
use serde_json::Value;
use sqlparser::dialect::{Dialect, MySqlDialect, PostgreSqlDialect, SQLiteDialect};
use sqlparser::tokenizer::{Token, Tokenizer, Whitespace};
use std::time::Duration;
use unicode_normalization::UnicodeNormalization;

pub(crate) const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_BATCH_BYTES: usize = 1024 * 1024;
const MAX_SQL_BYTES: usize = 16 * 1024;
const MAX_STATEMENTS: usize = 100;

fn invalid() -> RpcError {
	RpcError::new(ErrorKind::InvalidParams)
}

pub(crate) fn denied() -> RpcError {
	RpcError::with_detail(
		ErrorKind::PermissionDenied,
		"write target or statement is not allowed",
	)
}

pub(crate) fn production(name: &str) -> bool {
	let normalized = name.nfkc().collect::<String>().to_ascii_lowercase();
	normalized.contains("prod")
		|| normalized.contains("生产")
		|| normalized.chars().any(|c| {
			c.is_control()
				|| matches!(c,
				'\u{00ad}' | '\u{061c}' | '\u{200b}'..='\u{200f}'
				| '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
		})
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Savepoint {
	Create,
	Rollback,
	Release,
}

impl Savepoint {
	pub(crate) fn parse(value: Option<&Value>) -> Result<Self, RpcError> {
		match value.and_then(Value::as_str) {
			Some("create") => Ok(Self::Create),
			Some("rollback") => Ok(Self::Rollback),
			Some("release") => Ok(Self::Release),
			_ => Err(invalid()),
		}
	}

	pub(crate) fn sql(self) -> &'static str {
		match self {
			Self::Create => "SAVEPOINT nyala_user",
			Self::Rollback => "ROLLBACK TO SAVEPOINT nyala_user",
			Self::Release => "RELEASE SAVEPOINT nyala_user",
		}
	}
}

pub(crate) struct Statement {
	pub(crate) sql: String,
	pub(crate) bindings: Vec<Binding>,
	pub(crate) table: String,
	pub(crate) schema: Option<String>,
	expect_one: bool,
}

impl Statement {
	pub(crate) fn count(&self, total: &mut u64, affected: u64) -> Result<(), RpcError> {
		if self.expect_one && affected != 1 {
			return Err(RpcError::new(ErrorKind::WriteConflict));
		}
		*total = total.saturating_add(affected);
		if *total > 10_000 {
			return Err(RpcError::new(ErrorKind::ResourceLimit));
		}
		Ok(())
	}
}

/// Size and schema checks happen before a batch enters the worker queue.
/// SQL parsing runs on the owning worker, before executing the first statement.
pub(crate) fn parse(input: Option<&Value>) -> Result<Vec<Statement>, RpcError> {
	let list = input
		.and_then(Value::as_array)
		.filter(|v| (1..=MAX_STATEMENTS).contains(&v.len()))
		.ok_or_else(invalid)?;
	let mut bytes = 0;
	list.iter()
		.map(|item| {
			let fields = item.as_object().ok_or_else(invalid)?;
			if fields
				.keys()
				.any(|k| !matches!(k.as_str(), "sql" | "bindings" | "expectOne"))
			{
				return Err(invalid());
			}
			let sql = fields
				.get("sql")
				.and_then(Value::as_str)
				.filter(|s| (1..=MAX_SQL_BYTES).contains(&s.len()) && !s.contains('\0'))
				.ok_or_else(invalid)?;
			let expect_one = fields
				.get("expectOne")
				.map(|v| v.as_bool().ok_or_else(invalid))
				.transpose()?
				.unwrap_or(false);
			let bindings = if let Some(values) = fields.get("bindings") {
				let bindings = binding::parse(values)?;
				if let Some(items) = values.as_array() {
					bytes += items
						.iter()
						.filter_map(|item| item["value"].as_str())
						.map(str::len)
						.sum::<usize>();
				}
				bindings
			} else {
				Vec::new()
			};
			bytes += sql.len();
			if bytes > MAX_BATCH_BYTES {
				return Err(RpcError::new(ErrorKind::ResourceLimit));
			}
			Ok(Statement {
				sql: sql.to_owned(),
				bindings,
				expect_one,
				table: String::new(),
				schema: None,
			})
		})
		.collect()
}

#[derive(Clone, Copy, Eq, PartialEq)]
pub(crate) enum Driver {
	Sqlite,
	Postgres,
	Mysql,
}

impl Driver {
	pub(crate) fn quote(self, id: &str) -> String {
		let delimiter = if self == Self::Mysql { '`' } else { '"' };
		format!(
			"{delimiter}{}{delimiter}",
			id.replace(delimiter, &format!("{delimiter}{delimiter}"))
		)
	}

	pub(crate) fn compile(self, batch: &mut [Statement]) -> Result<(), RpcError> {
		let dialect: &dyn Dialect = match self {
			Self::Sqlite => &SQLiteDialect {},
			Self::Postgres => &PostgreSqlDialect {},
			Self::Mysql => &MySqlDialect {},
		};
		for statement in batch {
			if statement.sql.contains('\\') {
				return Err(denied());
			}
			let mut tokens = Tokenizer::new(dialect, &statement.sql)
				.tokenize()
				.map_err(|_| denied())?;
			tokens.retain(|token| {
				!matches!(
					token,
					Token::Whitespace(Whitespace::Space | Whitespace::Newline | Whitespace::Tab)
				)
			});
			let mut parser = Parser {
				tokens: &tokens,
				driver: self,
				parameters: 0,
			};
			statement.sql = parser.statement(statement)?;
		}
		Ok(())
	}
}

struct Parser<'a> {
	tokens: &'a [Token],
	driver: Driver,
	parameters: usize,
}

impl<'a> Parser<'a> {
	fn take(&mut self) -> Result<&'a Token, RpcError> {
		let (token, tail) = self.tokens.split_first().ok_or_else(denied)?;
		self.tokens = tail;
		Ok(token)
	}

	fn eat(&mut self, token: Token) -> bool {
		if self.tokens.first() == Some(&token) {
			self.tokens = &self.tokens[1..];
			true
		} else {
			false
		}
	}

	fn keyword(&mut self, word: &str) -> bool {
		if matches!(self.tokens.first(), Some(Token::Word(w)) if w.quote_style.is_none() && w.value.eq_ignore_ascii_case(word))
		{
			self.tokens = &self.tokens[1..];
			true
		} else {
			false
		}
	}

	fn identifier(&mut self) -> Result<String, RpcError> {
		let Token::Word(word) = self.take()? else {
			return Err(denied());
		};
		let name = &word.value;
		if name.is_empty()
			|| (word.quote_style.is_none()
				&& matches!(
					name.to_ascii_uppercase().as_str(),
					"TRUE"
						| "FALSE"
						| "NULL"
						| "CURRENT_TIME"
						| "CURRENT_DATE"
						| "CURRENT_TIMESTAMP"
				))
			|| name.chars().any(char::is_control)
			|| (self.driver == Driver::Postgres && name.len() > 63)
			|| (self.driver == Driver::Mysql && !crate::remote::mysql_name(name, 64))
			|| word.quote_style.is_some_and(|q| {
				q != if self.driver == Driver::Mysql {
					'`'
				} else {
					'"'
				}
			}) {
			return Err(denied());
		}
		Ok(
			if self.driver == Driver::Postgres && word.quote_style.is_none() {
				name.to_ascii_lowercase()
			} else {
				name.clone()
			},
		)
	}

	fn column(&mut self) -> Result<String, RpcError> {
		Ok(self.driver.quote(&self.identifier()?))
	}

	fn value(&mut self) -> Result<String, RpcError> {
		for keyword in ["NULL", "TRUE", "FALSE"] {
			if self.keyword(keyword) {
				// SQLite treats TRUE or FALSE as a column if one has that name.
				return Ok(match (self.driver, keyword) {
					(Driver::Sqlite, "TRUE") => "1",
					(Driver::Sqlite, "FALSE") => "0",
					_ => keyword,
				}
				.to_owned());
			}
		}
		let minus = self.eat(Token::Minus);
		match self.take()? {
			Token::Number(n, false)
				if n.bytes()
					.all(|c| c.is_ascii_digit() || b".eE+-".contains(&c))
					&& n.parse::<f64>().is_ok_and(f64::is_finite) =>
			{
				Ok(if minus { format!("-{n}") } else { n.clone() })
			}
			Token::SingleQuotedString(text) if !minus => {
				Ok(format!("'{}'", text.replace('\'', "''")))
			}
			Token::Placeholder(p) if !minus => {
				self.parameters += 1;
				let expected = if self.driver == Driver::Postgres {
					format!("${}", self.parameters)
				} else {
					"?".to_owned()
				};
				if *p != expected {
					return Err(invalid());
				}
				Ok(expected)
			}
			_ => Err(denied()),
		}
	}

	fn list(
		&mut self,
		item: fn(&mut Self) -> Result<String, RpcError>,
	) -> Result<String, RpcError> {
		if !self.eat(Token::LParen) {
			return Err(denied());
		}
		let mut out = vec![item(self)?];
		while self.eat(Token::Comma) {
			out.push(item(self)?);
		}
		if !self.eat(Token::RParen) {
			return Err(denied());
		}
		Ok(format!("({})", out.join(", ")))
	}

	fn predicate(&mut self) -> Result<String, RpcError> {
		let binary = self.driver == Driver::Mysql && self.keyword("BINARY");
		let mut column = self.column()?;
		if !binary && self.keyword("IS") {
			if !self.keyword("NULL") {
				return Err(denied());
			}
			return Ok(format!("{column} IS NULL"));
		}
		if self.keyword("COLLATE") {
			let driver = self.driver;
			match driver {
				Driver::Sqlite if self.keyword("BINARY") => column.push_str(" COLLATE BINARY"),
				Driver::Postgres if self.identifier()? == "C" => column.push_str(" COLLATE \"C\""),
				_ => return Err(denied()),
			}
		}
		if !self.eat(Token::Eq) || (binary && !self.keyword("BINARY")) {
			return Err(denied());
		}
		let value = self.value()?;
		Ok(if binary {
			format!("BINARY {column} = BINARY {value}")
		} else {
			format!("{column} = {value}")
		})
	}

	fn statement(&mut self, statement: &mut Statement) -> Result<String, RpcError> {
		let verb = if self.keyword("INSERT") && self.keyword("INTO") {
			"INSERT INTO"
		} else if self.keyword("UPDATE") {
			"UPDATE"
		} else if self.keyword("DELETE") && self.keyword("FROM") {
			"DELETE FROM"
		} else {
			return Err(denied());
		};
		let first = self.identifier()?;
		// A table's ON CONFLICT REPLACE can delete a different row without
		// counting it, and IGNORE can silently skip a change. Override both
		// on every SQLite write, without accepting caller-supplied policies.
		let emitted = match (self.driver, verb) {
			(Driver::Sqlite, "INSERT INTO") => "INSERT OR ABORT INTO",
			(Driver::Sqlite, "UPDATE") => "UPDATE OR ABORT",
			_ => verb,
		};
		let mut sql = format!("{emitted} ");
		if self.eat(Token::Period) {
			let lower = first.to_ascii_lowercase();
			if production(&first)
				|| lower.starts_with("pg_")
				|| lower == "information_schema"
				|| (self.driver == Driver::Sqlite && lower != "main")
			{
				return Err(denied());
			}
			sql.push_str(&self.driver.quote(&first));
			sql.push('.');
			statement.schema = Some(first);
			statement.table = self.identifier()?;
		} else {
			// Never let a search path resolve an unqualified write to pg_catalog.
			if self.driver == Driver::Postgres {
				sql.push_str("public.");
			}
			statement.table = first;
		}
		sql.push_str(&self.driver.quote(&statement.table));
		if verb == "INSERT INTO" {
			if self.tokens.first() == Some(&Token::LParen) {
				sql.push_str(&self.list(Self::column)?);
			}
			if !self.keyword("VALUES") {
				return Err(denied());
			}
			sql.push_str(" VALUES ");
			sql.push_str(&self.list(Self::value)?);
			while self.eat(Token::Comma) {
				sql.push_str(", ");
				sql.push_str(&self.list(Self::value)?);
			}
		} else {
			if verb == "UPDATE" {
				if !self.keyword("SET") {
					return Err(denied());
				}
				sql.push_str(" SET ");
				loop {
					sql.push_str(&self.column()?);
					if !self.eat(Token::Eq) {
						return Err(denied());
					}
					sql.push_str(" = ");
					sql.push_str(&self.value()?);
					if !self.eat(Token::Comma) {
						break;
					}
					sql.push_str(", ");
				}
			}
			if !self.keyword("WHERE") {
				return Err(denied());
			}
			sql.push_str(" WHERE ");
			sql.push_str(&self.predicate()?);
			while self.keyword("AND") {
				sql.push_str(" AND ");
				sql.push_str(&self.predicate()?);
			}
		}
		self.eat(Token::SemiColon);
		if !self.tokens.is_empty() || self.parameters != statement.bindings.len() {
			return Err(denied());
		}
		Ok(sql)
	}
}

pub(crate) enum Operation<'a> {
	Savepoint(Savepoint),
	Apply(&'a mut [Statement]),
}

/// A private savepoint brackets the entire batch, independently of the user's
/// savepoint. A failed batch is undone immediately and the owner may only roll
/// back the outer transaction. Never send COMMIT or retry on a lost socket.
pub(crate) trait Network {
	async fn control(&mut self, sql: &'static str) -> Result<(), RpcError>;
	async fn execute(&mut self, statement: &Statement) -> Result<u64, RpcError>;
}

pub(crate) async fn network(
	db: &mut impl Network,
	driver: Driver,
	op: Operation<'_>,
) -> Result<u64, RpcError> {
	let batch = match op {
		Operation::Savepoint(point) => return db.control(point.sql()).await.map(|()| 0),
		Operation::Apply(batch) => batch,
	};
	driver.compile(batch)?;
	db.control("SAVEPOINT nyala_batch").await?;
	let mut total = 0;
	for statement in batch {
		let result = db
			.execute(statement)
			.await
			.and_then(|n| statement.count(&mut total, n));
		if let Err(error) = result {
			if error.kind == ErrorKind::NetworkUnreachable {
				return Err(error);
			}
			db.control("ROLLBACK TO SAVEPOINT nyala_batch")
				.await
				.map_err(|_| RpcError::new(ErrorKind::UnknownCommitStatus))?;
			return Err(error.with_rollback(crate::error::Rollback::RolledBack));
		}
	}
	db.control("RELEASE SAVEPOINT nyala_batch").await?;
	Ok(total)
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	#[test]
	fn write_grammar_rejects_scripts_comments_functions_and_unqualified_changes() {
		for driver in [Driver::Sqlite, Driver::Postgres, Driver::Mysql] {
			for sql in [
				"COMMIT",
				"BEGIN",
				"DROP TABLE t",
				"TRUNCATE t",
				"INSERT INTO t VALUES (1); DELETE FROM t",
				"INSERT INTO t SELECT a FROM t",
				"INSERT OR REPLACE INTO t VALUES (1)",
				"INSERT OR IGNORE INTO t VALUES (1)",
				"UPDATE OR REPLACE t SET a=1 WHERE id=2",
				"UPDATE OR IGNORE t SET a=1 WHERE id=2",
				"INSERT IGNORE INTO t VALUES (1)",
				"INSERT INTO t VALUES ((SELECT 1))",
				"INSERT INTO t VALUES (1) ON CONFLICT DO NOTHING",
				"INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a=1",
				"UPDATE t SET a=1",
				"DELETE FROM t",
				"DELETE FROM t WHERE TRUE",
				"DELETE FROM t WHERE 1=1",
				"DELETE FROM t WHERE true=true",
				"DELETE FROM t WHERE a=a",
				"DELETE FROM t WHERE a = 1 OR 1=1",
				"DELETE FROM t WHERE a = 1 /*! OR 1=1 */",
				"DELETE FROM t WHERE a=1 RETURNING *",
				"UPDATE t SET a=load_file('name') WHERE id=1",
				"UPDATE t SET a = 1 FROM u WHERE t.id = u.id",
				"DELETE FROM pg_catalog.pg_class WHERE oid=1",
				"DELETE FROM production.t WHERE id=1",
				"UPDATE t SET a=1 WHERE id=1 -- ignore",
				"UPDATE t SET a=1 WHERE id=?",
			] {
				let mut items = parse(Some(&json!([{"sql":sql}]))).unwrap();
				assert!(driver.compile(&mut items).is_err(), "{sql}");
			}
			for sql in [
				"INSERT INTO t (a,b) VALUES (1,'O''Brien'), (2,NULL);",
				"UPDATE t SET a='; COMMIT; --', b=-1.25 WHERE id=1 AND a IS NULL",
				"DELETE FROM t WHERE id=42",
			] {
				let mut items = parse(Some(&json!([{"sql":sql}]))).unwrap();
				assert!(driver.compile(&mut items).is_ok(), "{sql}");
			}
		}
	}

	#[test]
	fn batch_limits_are_bytes_and_binding_errors_never_echo_sql() {
		let valid = json!({"sql":"INSERT INTO t VALUES (1)"});
		for invalid in [
			json!([]),
			json!([{}]),
			json!([{"sql":"试".repeat(6000)}]),
			json!([{"sql":"private","expectOne":1}]),
			json!([{"sql":"private","bind":[] }]),
			Value::Array(vec![valid; 101]),
			Value::Array(vec![
				json!({"sql":"?".repeat(64),"bindings": vec![json!({"type":"text","value":"x".repeat(4096)});64]});
				4
			]),
		] {
			let Some(error) = parse(Some(&invalid)).err() else {
				panic!("malformed or excessive batch accepted")
			};
			assert!(!error.to_json().to_string().contains("private"));
		}
	}

	#[test]
	fn production_check_matches_the_normalized_target() {
		for name in [
			"prod-db",
			"myPRODUCTION",
			"ＰＲＯＤ",
			"生产数据",
			"testing\u{202e}",
		] {
			assert!(production(name));
		}
		assert!(!production("nyala_test"));
	}
}
