/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! Conservative preview grammar, in addition to PostgreSQL's read-only transaction.
//! Unrecognized and user-defined functions require a separate capability review.

use std::ops::ControlFlow;

use sqlparser::ast::{Expr, ObjectName, Query, SetExpr, Statement, TableFactor, Visit, Visitor};
use sqlparser::dialect::PostgreSqlDialect;
use sqlparser::parser::Parser;
use sqlparser::tokenizer::{Token, Tokenizer};

use super::{ErrorKind, RpcError};

pub(crate) fn validate(sql: &str) -> Result<(), RpcError> {
	// The parser recursion limit covers nested subqueries. Left-deep expressions
	// such as a+b+c+… also need a bound before AST traversal and destruction.
	let too_large = || {
		RpcError::with_detail(
			ErrorKind::ResourceLimit,
			"PostgreSQL query exceeds the parser budget",
		)
	};
	let syntax = || RpcError::with_detail(ErrorKind::SqlSyntax, "expected one PostgreSQL query");
	if sql.len() > 256 * 1024 {
		return Err(too_large());
	}
	if sql.contains('\0') {
		return Err(syntax());
	}
	let dialect = PostgreSqlDialect {};
	let tokens = Tokenizer::new(&dialect, sql)
		.tokenize_with_location()
		.map_err(|_| syntax())?;
	if tokens
		.iter()
		.filter(|t| !matches!(t.token, Token::Whitespace(_)))
		.count()
		> 2048
	{
		return Err(too_large());
	}
	let statements = Parser::new(&dialect)
		.with_recursion_limit(32)
		.with_tokens_with_locations(tokens)
		.parse_statements()
		.map_err(|_| syntax())?;
	let [Statement::Query(query)] = &statements[..] else {
		return Err(denied());
	};
	if query.visit(&mut ReadOnly).is_break() {
		return Err(denied());
	}
	Ok(())
}

fn denied() -> RpcError {
	RpcError::with_detail(
		ErrorKind::ReadOnlyDenied,
		"only a single read-only query with supported built-in functions is allowed",
	)
}

fn read_body(body: &SetExpr) -> bool {
	match body {
		SetExpr::Select(select) => select.into.is_none(),
		SetExpr::SetOperation { left, right, .. } => read_body(left) && read_body(right),
		SetExpr::Values(_) | SetExpr::Query(_) => true,
		_ => false,
	}
}

struct ReadOnly;

impl Visitor for ReadOnly {
	type Break = ();

	fn pre_visit_query(&mut self, query: &Query) -> ControlFlow<()> {
		if !query.locks.is_empty() || !read_body(&query.body) {
			return ControlFlow::Break(());
		}
		ControlFlow::Continue(())
	}

	fn pre_visit_table_factor(&mut self, table: &TableFactor) -> ControlFlow<()> {
		match table {
			TableFactor::Table {
				name,
				args: Some(_),
				..
			}
			| TableFactor::Function { name, .. } => function(name),
			TableFactor::Table { .. }
			| TableFactor::Derived { .. }
			| TableFactor::NestedJoin { .. }
			| TableFactor::UNNEST { .. } => ControlFlow::Continue(()),
			_ => ControlFlow::Break(()),
		}
	}

	fn pre_visit_expr(&mut self, expr: &Expr) -> ControlFlow<()> {
		if let Expr::Function(call) = expr {
			return function(&call.name);
		}
		ControlFlow::Continue(())
	}
}

fn function(name: &ObjectName) -> ControlFlow<()> {
	let qualified = name.to_string().to_ascii_lowercase();
	let function = qualified.strip_prefix("pg_catalog.").unwrap_or(&qualified);
	match function {
		"count" | "sum" | "avg" | "min" | "max" | "abs" | "round" | "ceil" | "floor" | "length"
		| "char_length" | "octet_length" | "lower" | "upper" | "trim" | "substring" | "concat"
		| "concat_ws" | "coalesce" | "nullif" | "greatest" | "least" | "replace" | "now"
		| "date_part" | "date_trunc" | "to_char" | "current_date" | "current_timestamp"
		| "current_user" | "session_user" | "current_schema" | "current_setting"
		| "current_database" | "version" | "pg_backend_pid" | "pg_sleep" | "generate_series"
		| "repeat" | "decode" | "encode" | "row_number" | "rank" | "dense_rank" | "lag"
		| "lead" | "string_agg" => ControlFlow::Continue(()),
		_ => ControlFlow::Break(()),
	}
}
