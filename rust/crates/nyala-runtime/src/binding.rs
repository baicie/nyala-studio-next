/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! Parameters travel independently of SQL. Never format a user value into a statement,
//! a diagnostic or a log. The prepared statement owns the authoritative parameter count.

use crate::error::{ErrorKind, RpcError};
use rusqlite::types::{ToSqlOutput, ValueRef};
use serde_json::Value;

pub(crate) enum Binding {
	Text(String),
	Integer(i64),
	Real(f64),
	Boolean(bool),
	Null,
}

impl std::fmt::Debug for Binding {
	fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		out.write_str("Binding([redacted])")
	}
}

fn invalid() -> RpcError {
	RpcError::with_detail(
		ErrorKind::InvalidParams,
		"invalid parameter type, value or size",
	)
}

pub(crate) fn parse(value: &Value) -> Result<Vec<Binding>, RpcError> {
	let list = value
		.as_array()
		.filter(|v| (1..=64).contains(&v.len()))
		.ok_or_else(invalid)?;
	list.iter()
		.map(|item| {
			let record = item
				.as_object()
				.filter(|v| v.len() == 2)
				.ok_or_else(invalid)?;
			let value = record
				.get("value")
				.and_then(Value::as_str)
				.filter(|s| s.len() <= 4096 && !s.contains('\0'))
				.ok_or_else(invalid)?;
			match record.get("type").and_then(Value::as_str) {
				Some("text") => Ok(Binding::Text(value.to_owned())),
				Some("integer") => value.parse().map(Binding::Integer).map_err(|_| invalid()),
				Some("real") => value
					.parse::<f64>()
					.ok()
					.filter(|v| v.is_finite())
					.map(Binding::Real)
					.ok_or_else(invalid),
				Some("boolean") => value.parse().map(Binding::Boolean).map_err(|_| invalid()),
				Some("null") if value.is_empty() => Ok(Binding::Null),
				_ => Err(invalid()),
			}
		})
		.collect()
}

impl rusqlite::ToSql for Binding {
	fn to_sql(&self) -> rusqlite::Result<ToSqlOutput<'_>> {
		Ok(ToSqlOutput::Borrowed(match self {
			Self::Text(s) => ValueRef::Text(s.as_bytes()),
			Self::Integer(v) => ValueRef::Integer(*v),
			Self::Real(v) => ValueRef::Real(*v),
			Self::Boolean(v) => ValueRef::Integer(i64::from(*v)),
			Self::Null => ValueRef::Null,
		}))
	}
}

// The extended protocol can bind a UTF-8 value in text format even when the
// server inferred a numeric, date or UUID type. Postgres validates the value.
impl tokio_postgres::types::ToSql for Binding {
	fn to_sql(
		&self,
		_: &tokio_postgres::types::Type,
		out: &mut bytes::BytesMut,
	) -> Result<tokio_postgres::types::IsNull, Box<dyn std::error::Error + Sync + Send>> {
		use tokio_postgres::types::IsNull;
		match self {
			Self::Text(s) => out.extend_from_slice(s.as_bytes()),
			Self::Integer(v) => out.extend_from_slice(v.to_string().as_bytes()),
			Self::Real(v) => out.extend_from_slice(v.to_string().as_bytes()),
			Self::Boolean(v) => out.extend_from_slice(if *v { b"true" } else { b"false" }),
			Self::Null => return Ok(IsNull::Yes),
		}
		Ok(IsNull::No)
	}
	fn accepts(_: &tokio_postgres::types::Type) -> bool {
		true
	}
	fn encode_format(&self, _: &tokio_postgres::types::Type) -> tokio_postgres::types::Format {
		tokio_postgres::types::Format::Text
	}
	tokio_postgres::types::to_sql_checked!();
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	#[test]
	fn binding_is_bounded_strict_and_redacted() {
		for (kind, bad) in [
			("integer", "9223372036854775808"),
			("real", "NaN"),
			("real", "inf"),
			("boolean", "yes"),
			("null", "NULL"),
			("raw", "not-a-command"),
			("text", "\0"),
		] {
			assert!(parse(&json!([{"type":kind, "value":bad}])).is_err());
		}
		let v = json!({"type":"text", "value":"private-value"});
		assert!(parse(&json!([])).is_err());
		assert!(parse(&Value::Array(vec![v.clone(); 65])).is_err());
		assert!(parse(&json!([{"type":"text", "value":"界".repeat(1500)}])).is_err());
		let bindings = parse(&json!([v])).unwrap();
		assert!(!format!("{bindings:?}").contains("private-value"));
	}
}
