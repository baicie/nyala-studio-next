/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! Decode binary extended-protocol rows without routing numeric values through a float.

use std::fmt::Write;

use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, NaiveTime, Utc};
use serde_json::{json, Value};
use tokio_postgres::{
	types::{FromSql, Type},
	Row,
};

use super::{ErrorKind, RpcError};
use crate::value::{base64, MAX_BLOB_BYTES};

struct Binary<'a>(&'a [u8]);

impl<'a> FromSql<'a> for Binary<'a> {
	fn from_sql(_: &Type, raw: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
		Ok(Self(raw))
	}
	fn accepts(_: &Type) -> bool {
		true
	}
}

fn unsupported() -> RpcError {
	RpcError::with_detail(
		ErrorKind::ResourceLimit,
		"unsupported PostgreSQL value; cast the column to text",
	)
}

/// PostgreSQL NUMERIC stores groups of four decimal digits. Weight locates the
/// first group relative to the decimal point. Display scale includes trailing zeros.
pub(super) fn numeric(raw: &[u8]) -> Result<String, RpcError> {
	let [a, b, c, d, e, f, g, h, rest @ ..] = raw else {
		return Err(unsupported());
	};
	let count = u16::from_be_bytes([*a, *b]) as usize;
	let weight = i32::from(i16::from_be_bytes([*c, *d]));
	let sign = u16::from_be_bytes([*e, *f]);
	let scale = i32::from(u16::from_be_bytes([*g, *h]));
	if rest.len() != count * 2 || !matches!(sign, 0 | 0x4000) || scale > 16383 {
		return Err(unsupported());
	}
	let mut out = String::new();
	if sign == 0x4000 {
		out.push('-');
	}
	let first = weight.max(0);
	for group in (-(scale + 3) / 4..=first).rev() {
		let index = weight - group;
		let digit = if index < 0 || index as usize >= count {
			0
		} else {
			let i = index as usize * 2;
			u16::from_be_bytes([rest[i], rest[i + 1]])
		};
		if digit > 9999 {
			return Err(unsupported());
		}
		if group == -1 {
			out.push('.');
		}
		let width = if group == first { 1 } else { 4 };
		write!(out, "{digit:0width$}").map_err(|_| unsupported())?;
	}
	if let Some(point) = out.find('.') {
		out.truncate(point + 1 + scale as usize);
	}
	Ok(out)
}

fn year(year: i32) -> Result<(), RpcError> {
	if (1..=9999).contains(&year) {
		Ok(())
	} else {
		Err(unsupported())
	}
}

fn limit() -> RpcError {
	RpcError::with_detail(
		ErrorKind::ResourceLimit,
		"PostgreSQL result exceeds the display budget",
	)
}

fn cell(row: &Row, i: usize, budget: usize) -> Result<Value, RpcError> {
	let Some(Binary(raw)) = row
		.try_get::<_, Option<Binary<'_>>>(i)
		.map_err(|_| unsupported())?
	else {
		return Ok(json!({"type":"null"}));
	};
	// Reject an oversized field before making a second copy for the JSON result.
	if raw.len() > budget || raw.len() > crate::framing::DEFAULT_FRAME_MAX_BYTES as usize {
		return Err(limit());
	}
	let ty = row.columns()[i].type_();
	let text = |s: &str| json!({"type":"string","value":s});
	let integer = |n: i64| json!({"type":"int64","text":n.to_string()});
	let float = |n: f64| {
		if n.is_finite() {
			Ok(json!({"type":"float64","value":n}))
		} else {
			Err(unsupported())
		}
	};
	macro_rules! get {
		($t:ty) => {
			<$t>::from_sql(ty, raw).map_err(|_| unsupported())?
		};
	}
	Ok(match *ty {
		Type::BOOL => json!({"type":"bool","value":get!(bool)}),
		Type::INT2 => integer(i64::from(get!(i16))),
		Type::INT4 => integer(i64::from(get!(i32))),
		Type::INT8 => integer(get!(i64)),
		Type::OID => integer(i64::from(get!(u32))),
		Type::FLOAT4 => float(f64::from(get!(f32)))?,
		Type::FLOAT8 => float(get!(f64))?,
		Type::NUMERIC => json!({"type":"decimal","text":numeric(raw)?}),
		Type::TEXT
		| Type::VARCHAR
		| Type::BPCHAR
		| Type::NAME
		| Type::JSON
		| Type::XML
		| Type::UNKNOWN => text(std::str::from_utf8(raw).map_err(|_| unsupported())?),
		Type::JSONB if raw.first() == Some(&1) => {
			text(std::str::from_utf8(&raw[1..]).map_err(|_| unsupported())?)
		}
		Type::BYTEA if raw.len() > MAX_BLOB_BYTES => return Err(limit()),
		Type::BYTEA => {
			json!({"type":"bytes","encoding":"base64","data":base64(raw)})
		}
		Type::TIMESTAMPTZ => {
			let value = get!(DateTime<Utc>);
			year(value.year())?;
			json!({"type":"timestampTz","iso":value.to_rfc3339_opts(chrono::SecondsFormat::AutoSi,true)})
		}
		Type::DATE => {
			let date = get!(NaiveDate);
			year(date.year())?;
			json!({"type":"date","iso":date.to_string()})
		}
		Type::TIMESTAMP => text(&get!(NaiveDateTime).to_string()),
		Type::TIME => text(&get!(NaiveTime).to_string()),
		Type::VOID => text(""),
		_ => return Err(unsupported()),
	})
}

/// Bound retained payload bytes and the number of small tagged cells. The
/// registry additionally checks the escaped JSON size against the frame limit.
pub(super) fn decode(row: Row, budget: &mut usize) -> Result<Vec<Value>, RpcError> {
	if row.len() > *budget / 64 {
		return Err(limit());
	}
	let mut decoded = Vec::with_capacity(row.len());
	for index in 0..row.len() {
		let cell = cell(&row, index, *budget)?;
		let size = cell.as_object().map_or(0, |obj| {
			obj.values()
				.filter_map(Value::as_str)
				.map(str::len)
				.sum::<usize>()
		});
		*budget = budget.checked_sub(size + 64).ok_or_else(limit)?;
		decoded.push(cell);
	}
	Ok(decoded)
}
