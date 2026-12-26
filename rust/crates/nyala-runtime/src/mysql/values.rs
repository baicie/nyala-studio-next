/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! Binary prepared statements keep signed, unsigned and exact decimal values separate.
use super::{ErrorKind, RpcError};
use crate::value::{base64, MAX_BLOB_BYTES};
use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use serde_json::{json, Value};
use sqlx_core::{column::Column, row::Row, type_info::TypeInfo, value::ValueRef};
use sqlx_mysql::{types::MySqlTime, MySqlRow};

fn unsupported() -> RpcError {
	RpcError::with_detail(
		ErrorKind::ResourceLimit,
		"unsupported MySQL value; cast the column to CHAR",
	)
}
fn limit() -> RpcError {
	RpcError::with_detail(
		ErrorKind::ResourceLimit,
		"MySQL result exceeds the display budget",
	)
}

fn cell(row: &MySqlRow, i: usize, budget: usize) -> Result<Value, RpcError> {
	let ty = row.columns()[i].type_info().name();
	macro_rules! get {
		($t:ty) => {
			row.try_get_unchecked::<$t, _>(i)
				.map_err(|_| unsupported())?
		};
	}
	let raw = row.try_get_raw(i).map_err(|_| unsupported())?;
	if raw.is_null() {
		// SQLx classifies MySQL zero dates as null. A non-null wire field
		// in this case must not silently become SQL NULL.
		if matches!(ty, "DATETIME" | "TIMESTAMP" | "DATE")
			&& row.try_get_unchecked::<&[u8], _>(i).is_ok()
		{
			return Err(unsupported());
		}
		return Ok(json!({"type":"null"}));
	}
	if get!(&[u8]).len() > budget.min(crate::framing::DEFAULT_FRAME_MAX_BYTES as usize) {
		return Err(limit());
	}
	let integer = |n: i64| json!({"type":"int64","text":n.to_string()});
	let float = |v: f64| {
		if v.is_finite() {
			Ok(json!({"type":"float64","value":v}))
		} else {
			Err(unsupported())
		}
	};
	Ok(match ty {
		"BOOLEAN" => match get!(i8) {
			0 => json!({"type":"bool","value":false}),
			1 => json!({"type":"bool","value":true}),
			other => integer(i64::from(other)),
		},
		"TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "BIGINT" => integer(get!(i64)),
		"TINYINT UNSIGNED" | "SMALLINT UNSIGNED" | "MEDIUMINT UNSIGNED" | "INT UNSIGNED"
		| "BIGINT UNSIGNED" | "YEAR" => {
			let n = get!(u64);
			if let Ok(v) = i64::try_from(n) {
				integer(v)
			} else {
				json!({"type":"decimal","text":n.to_string()})
			}
		}
		"FLOAT" => float(f64::from(get!(f32)))?,
		"DOUBLE" => float(get!(f64))?,
		"DECIMAL" => json!({"type":"decimal","text":get!(&str)}),
		"DATE" => json!({"type":"date","iso":get!(NaiveDate).to_string()}),
		"TIMESTAMP" => {
			json!({"type":"timestampTz","iso":get!(DateTime<Utc>).to_rfc3339_opts(chrono::SecondsFormat::AutoSi,true)})
		}
		"DATETIME" => json!({"type":"string","value":get!(NaiveDateTime).to_string()}),
		"TIME" => json!({"type":"string","value":get!(MySqlTime).to_string()}),
		"CHAR" | "VARCHAR" | "TINYTEXT" | "TEXT" | "MEDIUMTEXT" | "LONGTEXT" | "JSON" | "ENUM"
		| "SET" => json!({"type":"string","value":get!(&str)}),
		"BINARY" | "VARBINARY" | "BLOB" | "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB" | "BIT"
		| "GEOMETRY" => {
			let bytes = get!(&[u8]);
			if bytes.len() > MAX_BLOB_BYTES {
				return Err(limit());
			}
			json!({"type":"bytes","encoding":"base64","data":base64(bytes)})
		}
		_ => return Err(unsupported()),
	})
}

pub(super) fn decode(row: MySqlRow, budget: &mut usize) -> Result<Vec<Value>, RpcError> {
	if row.len() > *budget / 64 {
		return Err(limit());
	}
	let mut cells = Vec::with_capacity(row.len());
	for i in 0..row.len() {
		let value = cell(&row, i, *budget)?;
		let size = value.as_object().map_or(0, |v| {
			v.values()
				.filter_map(Value::as_str)
				.map(str::len)
				.sum::<usize>()
		});
		*budget = budget.checked_sub(size + 64).ok_or_else(limit)?;
		cells.push(value);
	}
	Ok(cells)
}
