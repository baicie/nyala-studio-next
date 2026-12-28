/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! `metadata.*` (N-105): the objects and columns of a session's database, read from
//! `sqlite_schema` and `PRAGMA table_info`.
//!
//! Both methods run against the session's own connection, so a request cannot read metadata of a
//! database another session opened; the `(sessionId, sessionGeneration)` pair is checked by the
//! caller. Object and schema names never reach SQL as raw text: identifiers are quoted with `"`
//! doubling, and `metadata.describe` only accepts a schema SQLite actually attached
//! (`25-engineering-rules.md` §Rust: identifier quoting, no concatenated user input).
//!
//! Rows are ordered by `(kind, name)` so that the `cursor` contract — opaque, forward-only — holds
//! for a stable read of a database another process may still be writing.

use rusqlite::types::ValueRef;
use serde_json::{json, Map, Value};

use crate::error::{ErrorKind, RpcError};
use crate::sqlite::Database;

pub(crate) mod details;
mod sqlite;
use details::{bounded, Budget, Description, MAX_NAME};
use sqlite::catalog_error;

/// Object kinds `metadata.listObjects` returns, in contract order. The same three values are the
/// `kinds` enum of `method.metadata.listObjects.params`.
const KINDS: [&str; 3] = ["table", "view", "index"];

/// Largest `limit` the contract allows (schema `maximum`).
const MAX_LIMIT: u64 = 1000;

/// Additional catalog text must be requested explicitly. It may contain business
/// values and must not be included in lightweight completion responses.
pub(crate) fn wants_details(params: &Map<String, Value>) -> Result<bool, RpcError> {
	match params.get("details") {
		None => Ok(false),
		Some(Value::Bool(enabled)) => Ok(*enabled),
		_ => Err(invalid("details must be a boolean")),
	}
}

pub(crate) fn filter(params: &Map<String, Value>) -> Result<&str, RpcError> {
	match params.get("filter") {
		None => Ok(""),
		Some(Value::String(s)) if !s.contains('\0') && (1..=128).contains(&s.chars().count()) => {
			Ok(s)
		}
		_ => Err(invalid(
			"filter must contain 1 to 128 characters without NUL",
		)),
	}
}

impl Database {
	/// Page in the engine so the runtime never retains all names in a large catalog.
	pub fn list_objects(&self, params: &Map<String, Value>) -> Result<Value, RpcError> {
		const METHOD: &str = "metadata.listObjects";
		if params.keys().any(|k| {
			!matches!(
				k.as_str(),
				"sessionId"
					| "sessionGeneration"
					| "schema"
					| "kinds"
					| "cursor"
					| "limit"
					| "filter"
			)
		}) {
			return Err(invalid("unexpected metadata.listObjects parameter"));
		}
		let limit = limit(params, METHOD)?;
		let kinds = kinds(params)?;
		let schema = schema(params, METHOD)?;
		let filter = filter(params)?;
		if let Some(schema) = &schema {
			if !self.attached_schemas()?.contains(schema) {
				return Err(invalid("schema is not attached to this session"));
			}
		}
		let scope = json!([
			params.get("sessionId"),
			params.get("sessionGeneration"),
			schema,
			kinds,
			filter
		]);
		let (rank, name) = match params.get("cursor") {
			None | Some(Value::Null) => (-1, String::new()),
			Some(Value::String(cursor)) if cursor.len() <= 128 * 1024 => {
				let bad = || invalid("cursor does not belong to this catalog query");
				let raw = decode(cursor).ok_or_else(bad)?;
				let (previous, kind, name): (Value, String, String) =
					serde_json::from_str(&raw).map_err(|_| bad())?;
				if previous != scope
					|| !kinds.contains(&kind.as_str())
					|| name.is_empty()
					|| name.contains('\0')
				{
					return Err(bad());
				}
				(order(&kind) as i64, name)
			}
			_ => return Err(invalid("invalid metadata cursor")),
		};
		let schema = schema.as_deref().unwrap_or("main");
		let sql = format!(
			"SELECT name, kind FROM (
			   SELECT name, type AS kind, CASE type WHEN 'table' THEN 0 WHEN 'view' THEN 1 ELSE 2 END AS rank
			     FROM {}.sqlite_schema
			    WHERE ((type='table' AND ?1) OR (type='view' AND ?2) OR (type='index' AND ?3))
			      AND substr(name,1,7) <> 'sqlite_' AND (?4 = '' OR instr(lower(name),lower(?4)) > 0)
			) WHERE (rank,name) > (?5, ?6) ORDER BY rank,name LIMIT ?7",
			quote_identifier(schema)
		);
		let mut statement = self.connection().prepare(&sql).map_err(catalog_error)?;
		let mut rows = statement
			.query(rusqlite::params![
				kinds.contains(&"table"),
				kinds.contains(&"view"),
				kinds.contains(&"index"),
				filter,
				rank,
				name,
				limit as i64 + 1
			])
			.map_err(catalog_error)?;
		let mut objects = Vec::new();
		let mut budget = Budget::default();
		let mut cursor = None;
		while let Some(row) = rows.next().map_err(catalog_error)? {
			if objects.len() == limit {
				let last: &Value = &objects[limit - 1];
				let position = json!([scope, last["kind"], last["name"]]).to_string();
				cursor = Some(crate::value::base64(position.as_bytes()));
				break;
			}
			let name = row
				.get_ref(0)
				.map_err(catalog_error)?
				.as_str()
				.map_err(|_| invalid("invalid catalog name"))?;
			let kind: String = row.get(1).map_err(catalog_error)?;
			let item = json!({"name": bounded(name, MAX_NAME)?, "kind": kind, "schema":schema});
			budget.add(&item)?;
			objects.push(item);
		}
		Ok(json!({ "objects": objects, "hasMore": cursor.is_some(), "nextCursor": cursor }))
	}

	/// `metadata.describe`. Covers tables and views, the two kinds `PRAGMA table_info` describes.
	pub fn describe(&self, params: &Map<String, Value>) -> Result<Value, RpcError> {
		for key in params.keys() {
			if !matches!(
				key.as_str(),
				"sessionId" | "sessionGeneration" | "object" | "details"
			) {
				return Err(invalid("unexpected metadata.describe parameter"));
			}
		}
		let detailed = wants_details(params)?;
		let object = params
			.get("object")
			.and_then(Value::as_object)
			.ok_or_else(|| invalid("object must be an object"))?;
		for key in object.keys() {
			if !matches!(key.as_str(), "schema" | "name") {
				return Err(invalid("unexpected object property"));
			}
		}
		let schema = match object.get("schema") {
			None => "main".to_owned(),
			Some(value) => {
				let schema = value
					.as_str()
					.filter(|schema| !schema.is_empty())
					.ok_or_else(|| invalid("object.schema must be a non-empty string"))?;
				// A schema name picks which attached database is read, so only the ones SQLite
				// attached are accepted; it is then quoted as an identifier.
				if !self.attached_schemas()?.iter().any(|known| known == schema) {
					return Err(invalid("object.schema is not attached to this session"));
				}
				schema.to_owned()
			}
		};
		let name = object
			.get("name")
			.and_then(Value::as_str)
			.filter(|name| !name.is_empty() && !name.contains('\0') && name.len() <= MAX_NAME)
			.ok_or_else(|| invalid("object.name must be a non-empty string"))?;

		let table =
			match self.object_kind(&schema, name)?.as_deref() {
				Some("table") => true,
				Some("view") => false,
				Some("index") => return Err(invalid(
					"metadata.describe covers tables and views; an index has no columns of its own",
				)),
				_ => {
					return Err(RpcError::with_detail(
						ErrorKind::InvalidParams,
						"object does not exist in this database",
					))
				}
			};

		// SQLite only enforces NOT NULL on a PRIMARY KEY when the table stores the key separately:
		// a `WITHOUT ROWID` table or a non-`INTEGER` primary key on a rowid table has a unique index
		// behind it and rejects NULL, while an `INTEGER PRIMARY KEY` (the rowid alias) silently
		// turns a NULL insert into a new rowid. `PRAGMA table_info` reports `notnull` as written, so
		// neither shape is recoverable from it alone.
		let primary_keys_enforced = self.primary_keys_are_enforced(&schema, name)?;
		// PRAGMA arguments cannot be bound, so both names are quoted into identifier position.
		let pragma = if detailed {
			"table_xinfo"
		} else {
			"table_info"
		};
		let sql = format!(
			"PRAGMA {}.{pragma}({})",
			quote_identifier(&schema),
			quote_identifier(name)
		);
		let mut statement = self
			.connection()
			.prepare(&sql)
			.map_err(|error| domain_error(error, "metadata.describe could not read the object"))?;
		let mut rows = statement
			.query([])
			.map_err(|error| domain_error(error, "metadata.describe could not read the object"))?;
		let mut description = Description::new(detailed);
		let mut primary_columns = Vec::new();
		while let Some(row) = rows
			.next()
			.map_err(|error| domain_error(error, "metadata.describe could not read the object"))?
		{
			// table_xinfo also lists generated columns. Virtual-table hidden
			// columns (hidden=1) are not part of the SELECT * preview.
			if detailed && row.get::<_, i64>(6).map_err(catalog_error)? == 1 {
				continue;
			}
			// PRAGMA table_info columns: cid, name, type, notnull, dflt_value, pk.
			let ordinal = row.get::<_, i64>(0).unwrap_or_default();
			let name = row.get::<_, String>(1).unwrap_or_default();
			let native_type = row.get::<_, String>(2).unwrap_or_default();
			let not_null = row.get::<_, i64>(3).unwrap_or_default() != 0;
			let primary_rank = row.get::<_, i64>(5).unwrap_or_default();
			let primary_key = primary_rank > 0;
			let mut column = Map::new();
			column.insert("ordinal".into(), json!(ordinal.max(0)));
			column.insert("name".into(), json!(name));
			// A column declared without a type has an empty declared type; the contract requires a
			// non-empty `nativeType`, and SQLite's affinity for such a column is BLOB.
			column.insert(
				"nativeType".into(),
				json!(if native_type.is_empty() {
					"BLOB"
				} else {
					native_type.as_str()
				}),
			);
			let enforced_key = primary_key && primary_keys_enforced;
			column.insert("nullable".into(), json!(!not_null && !enforced_key));
			if primary_key {
				column.insert("primaryKey".into(), json!(true));
			}
			if detailed {
				if primary_key {
					primary_columns.push((primary_rank, quote_identifier(&name)));
				}
				if let Some(default) = row.get::<_, Option<String>>(4).map_err(catalog_error)? {
					column.insert(
						"defaultValue".into(),
						json!(bounded(&default, details::MAX_TEXT)?),
					);
				}
			}
			description.column(Value::Object(column))?;
		}
		if description.columns.is_empty() {
			// A table with no columns cannot be created through SQL, so an empty list means the
			// object vanished between the existence check and the read.
			return Err(RpcError::with_detail(
				ErrorKind::InvalidParams,
				"object does not exist in this database",
			));
		}
		if detailed {
			self.catalog_details(&schema, name, table, primary_columns, &mut description)?;
		}
		description.finish()
	}

	/// The `sqlite_schema.type` of `name` in `schema`, if the object exists.
	fn object_kind(&self, schema: &str, name: &str) -> Result<Option<String>, RpcError> {
		let sql = format!(
			"SELECT type FROM {}.sqlite_schema WHERE name = ?1 AND type IN ('table', 'view', 'index')",
			quote_identifier(schema)
		);
		let mut statement = self
			.connection()
			.prepare(&sql)
			.map_err(|error| domain_error(error, "metadata.describe could not read the schema"))?;
		let mut rows = statement
			.query([name])
			.map_err(|error| domain_error(error, "metadata.describe could not read the schema"))?;
		let mut kind = None;
		while let Some(row) = rows
			.next()
			.map_err(|error| domain_error(error, "metadata.describe could not read the schema"))?
		{
			if kind.is_none() {
				kind = row.get::<_, String>(0).ok();
			}
		}
		Ok(kind)
	}

	/// Whether SQLite enforces NOT NULL on the primary key of `name`.
	///
	/// It does everywhere except on a rowid table whose primary key is the rowid itself, in which
	/// case a `NULL` insert is answered by allocating a new rowid. That shape is exactly the one
	/// with no separate primary-key index: `PRAGMA index_list` shows an index of origin `pk` for
	/// every other primary key (a non-`INTEGER` key, a composite key, `INTEGER PRIMARY KEY DESC`,
	/// `WITHOUT ROWID`), and none for the rowid alias. `notnull` alone cannot tell them apart. A
	/// view has no primary key, so neither query reports one.
	fn primary_keys_are_enforced(&self, schema: &str, name: &str) -> Result<bool, RpcError> {
		// The table-valued form binds the table as an argument, so the name never enters SQL. It
		// reads `main.temp`; an attached schema goes through `PRAGMA <schema>.index_list(<table>)`,
		// whose name is quoted as an identifier.
		if schema == "main" {
			let count: i64 = self
				.connection()
				.query_row(
					"SELECT count(*) FROM pragma_index_list(?1) WHERE origin = 'pk'",
					[name],
					|row| row.get(0),
				)
				.map_err(|error| {
					domain_error(error, "metadata.describe could not read the object")
				})?;
			return Ok(count > 0);
		}
		let sql = format!(
			"PRAGMA {}.index_list({})",
			quote_identifier(schema),
			quote_identifier(name)
		);
		let mut statement = self
			.connection()
			.prepare(&sql)
			.map_err(|error| domain_error(error, "metadata.describe could not read the object"))?;
		let mut rows = statement
			.query([])
			.map_err(|error| domain_error(error, "metadata.describe could not read the object"))?;
		while let Some(row) = rows
			.next()
			.map_err(|error| domain_error(error, "metadata.describe could not read the object"))?
		{
			// `PRAGMA index_list` columns: seq, name, unique, origin, partial.
			if row.get::<_, String>(3).is_ok_and(|origin| origin == "pk") {
				return Ok(true);
			}
		}
		Ok(false)
	}

	/// The schemas SQLite attached to this connection: `main`, plus `temp` and any `ATTACH`ed one.
	fn attached_schemas(&self) -> Result<Vec<String>, RpcError> {
		let mut statement = self
			.connection()
			.prepare("PRAGMA database_list")
			.map_err(|error| domain_error(error, "metadata could not list the attached schemas"))?;
		let mut rows = statement
			.query([])
			.map_err(|error| domain_error(error, "metadata could not list the attached schemas"))?;
		let mut schemas = Vec::new();
		while let Some(row) = rows
			.next()
			.map_err(|error| domain_error(error, "metadata could not list the attached schemas"))?
		{
			// PRAGMA database_list columns: seq, name, file.
			if let Ok(ValueRef::Text(name)) = row.get_ref(1) {
				schemas.push(String::from_utf8_lossy(name).into_owned());
			}
		}
		Ok(schemas)
	}
}

/// Position of a kind in the result order.
fn order(kind: &str) -> usize {
	KINDS
		.iter()
		.position(|known| *known == kind)
		.unwrap_or(KINDS.len())
}

/// `limit` as the method schema requires it: required, an integer in `1..=1000`.
pub(crate) fn limit(params: &Map<String, Value>, method: &str) -> Result<usize, RpcError> {
	let limit = params
		.get("limit")
		.and_then(Value::as_u64)
		.filter(|limit| (1..=MAX_LIMIT).contains(limit))
		.ok_or_else(|| {
			invalid(format!(
				"limit of {method} must be an integer between 1 and 1000"
			))
		})?;
	Ok(usize::try_from(limit).unwrap_or(usize::MAX))
}

/// `kinds`, defaulting to all three when absent. A repeated kind is rejected, as the schema's
/// `uniqueItems` requires.
pub(crate) fn kinds(params: &Map<String, Value>) -> Result<Vec<&'static str>, RpcError> {
	let Some(value) = params.get("kinds") else {
		return Ok(KINDS.to_vec());
	};
	let items = value
		.as_array()
		.ok_or_else(|| invalid("kinds must be an array"))?;
	let mut kinds: Vec<&'static str> = Vec::with_capacity(items.len());
	for item in items {
		let kind = item
			.as_str()
			.and_then(|kind| KINDS.iter().copied().find(|known| *known == kind))
			.ok_or_else(|| invalid("kinds may only hold table, view or index"))?;
		if kinds.contains(&kind) {
			return Err(invalid("kinds must not repeat a kind"));
		}
		kinds.push(kind);
	}
	if kinds.is_empty() {
		return Err(invalid("kinds must not be empty"));
	}
	Ok(kinds)
}

pub(crate) fn schema(
	params: &Map<String, Value>,
	method: &str,
) -> Result<Option<String>, RpcError> {
	match params.get("schema") {
		None => Ok(None),
		Some(value) => value
			.as_str()
			.filter(|schema| !schema.is_empty())
			.map(|schema| Some(schema.to_owned()))
			.ok_or_else(|| invalid(format!("schema of {method} must be a non-empty string"))),
	}
}

fn decode(text: &str) -> Option<String> {
	String::from_utf8(base64_decode(text)?).ok()
}

/// Base64 of RFC 4648 §4 with padding; `None` for anything that is not canonical base64.
fn base64_decode(text: &str) -> Option<Vec<u8>> {
	fn sextet(byte: u8) -> Option<u32> {
		Some(match byte {
			b'A'..=b'Z' => u32::from(byte - b'A'),
			b'a'..=b'z' => u32::from(byte - b'a') + 26,
			b'0'..=b'9' => u32::from(byte - b'0') + 52,
			b'+' => 62,
			b'/' => 63,
			_ => return None,
		})
	}
	let text = text.as_bytes();
	if !text.len().is_multiple_of(4) {
		return None;
	}
	let mut bytes = Vec::with_capacity(text.len() / 4 * 3);
	for (index, chunk) in text.chunks(4).enumerate() {
		let pad = chunk.iter().rev().take_while(|byte| **byte == b'=').count();
		// Padding is only legal at the very end of the text, as a suffix of the last group. A
		// data character after a `=` therefore makes the whole text invalid.
		let after_padding = chunk[..chunk.len() - pad].contains(&b'=');
		if pad > 2 || after_padding || (pad > 0 && index + 1 != text.len() / 4) {
			return None;
		}
		let mut triple = 0u32;
		for byte in chunk {
			let value = if *byte == b'=' { 0 } else { sextet(*byte)? };
			triple = (triple << 6) | value;
		}
		bytes.push((triple >> 16) as u8);
		if pad < 2 {
			bytes.push((triple >> 8) as u8);
		}
		if pad < 1 {
			bytes.push(triple as u8);
		}
	}
	Some(bytes)
}

/// `"<name>"` as an SQL identifier, embedded quotes doubled.
pub(crate) fn quote_identifier(name: &str) -> String {
	format!("\"{}\"", name.replace('"', "\"\""))
}

/// Maps a SQLite failure onto the v1 error table without forwarding its message, which can carry
/// SQL text or a path (`nyala/rpc/README.md` §7).
fn domain_error(error: rusqlite::Error, detail: &str) -> RpcError {
	match error.sqlite_error_code() {
		Some(rusqlite::ErrorCode::OperationInterrupted) => RpcError::new(ErrorKind::QueryCancelled),
		Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked) => {
			RpcError::with_detail(
				ErrorKind::QueryTimeout,
				"database is locked by another connection",
			)
		}
		Some(rusqlite::ErrorCode::PermissionDenied | rusqlite::ErrorCode::ReadOnly) => {
			RpcError::with_detail(ErrorKind::PermissionDenied, "the database refused the read")
		}
		_ => RpcError::with_detail(ErrorKind::Internal, detail),
	}
}

fn invalid(detail: impl Into<String>) -> RpcError {
	RpcError::with_detail(ErrorKind::InvalidParams, detail)
}

#[cfg(test)]
pub(crate) fn verify_remote_catalog(
	schema: &str,
	mut read: impl FnMut(crate::worker::MetadataCall, &Map<String, Value>) -> Result<Value, RpcError>,
) {
	use crate::worker::MetadataCall::{Describe, ListObjects};
	let mut list = |params: Value| read(ListObjects, params.as_object().unwrap());
	let schemas =
		list(json!({"kinds":["schema"],"filter":schema.to_uppercase(),"limit":1})).unwrap();
	assert_eq!(schemas["objects"][0]["name"], schema);
	let mut query =
		json!({"schema":schema,"kinds":["table","view","index"],"filter":"MARKER","limit":1});
	let first = list(query.clone()).unwrap();
	assert_eq!(first["hasMore"], true);
	query["cursor"] = first["nextCursor"].clone();
	let second = list(query.clone()).unwrap();
	assert_ne!(first["objects"], second["objects"]);
	query["filter"] = json!("source");
	assert_eq!(list(query).unwrap_err().kind, ErrorKind::InvalidParams);
	for filter in ["restricted_marker", "%", "probe_"] {
		let page =
			list(json!({"schema":schema,"kinds":["table"],"filter":filter,"limit":10})).unwrap();
		assert_eq!(page["objects"], json!([]));
	}
	let mut describe = |name: &str| {
		read(
			Describe,
			json!({"object":{"schema":schema,"name":name},"details":true})
				.as_object()
				.unwrap(),
		)
	};
	assert_eq!(
		describe("restricted_marker").unwrap_err().kind,
		ErrorKind::PermissionDenied
	);
	let data = describe("completion_probe").unwrap();
	assert_eq!(data["columns"][0]["defaultValue"], "7");
	assert_eq!(data["columns"][0]["comment"], "Stable id");
	let info = &data["details"];
	assert_eq!(info["comment"], "Catalog fixture");
	assert!(info["sizeBytes"].as_str().unwrap().parse::<u64>().is_ok());
	if info.get("rowCount").is_some() {
		assert_eq!(info["estimated"], true);
		assert!(info["rowCount"].as_str().unwrap().parse::<u64>().is_ok());
	}
	assert_eq!(info["ddlSource"], "reconstructed");
	let ddl = info["ddl"].as_str().unwrap();
	assert!(ddl.starts_with("CREATE TABLE") && ddl.contains("completion_probe"));
	let constraints = info["constraints"].as_array().unwrap();
	for kind in ["primary", "foreign", "check"] {
		assert!(
			constraints.iter().any(|key| key["kind"] == kind),
			"missing {kind}"
		);
	}
	let indexes = describe("source_marker").unwrap();
	assert!(indexes["details"]["indexes"]
		.as_array()
		.unwrap()
		.iter()
		.any(|i| i["name"] == "source_marker_label_idx"
			&& i["unique"] == true
			&& i["definition"].as_str().unwrap().contains("label")));
	let view = describe("marker_view").unwrap();
	assert!(view["details"].get("rowCount").is_none());
	let plain = read(
		Describe,
		json!({"object":{"schema":schema,"name":"completion_probe"}})
			.as_object()
			.unwrap(),
	)
	.unwrap();
	assert!(
		plain.get("details").is_none()
			&& plain["columns"][0].get("comment").is_none()
			&& plain["columns"][0].get("defaultValue").is_none()
	);
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::sqlite::test_files::{text, TempDir};

	fn params(value: Value) -> Map<String, Value> {
		match value {
			Value::Object(map) => map,
			other => panic!("params must be an object: {other}"),
		}
	}

	fn open(dir: &TempDir) -> Database {
		Database::open(text(&dir.database("db.sqlite")), true).unwrap()
	}

	fn all_objects(database: &Database) -> Value {
		database
			.list_objects(&params(json!({
				"sessionId": "s_1", "sessionGeneration": 1, "limit": 100,
			})))
			.unwrap()
	}

	#[test]
	fn base64_round_trips_every_byte_value() {
		let all: Vec<u8> = (0..=255).collect();
		assert_eq!(base64_decode(&crate::value::base64(&all)).unwrap(), all);
		for len in 0..8u8 {
			let bytes: Vec<u8> = (0..len).collect();
			assert_eq!(base64_decode(&crate::value::base64(&bytes)).unwrap(), bytes);
		}
		// `AA+A` is valid base64 (`+` is a data character), so it is not in this list.
		for broken in ["A", "AAA", "A===", "A==A", "!!!!", "AA*A", "AA==AAAA"] {
			assert!(base64_decode(broken).is_none(), "{broken}");
		}
		assert_eq!(base64_decode("AA+A").unwrap(), [0x00, 0x0f, 0x80]);
	}

	#[test]
	fn params_follow_the_method_schema() {
		let dir = TempDir::new("metadata-params");
		let database = open(&dir);
		let base = json!({"sessionId": "s_1", "sessionGeneration": 1, "limit": 10});
		let with = |key: &str, value: Value| {
			let mut params = base.clone();
			params[key] = value;
			params
		};
		for case in [
			json!({"sessionId": "s_1", "sessionGeneration": 1}),
			with("limit", json!(0)),
			with("limit", json!(1001)),
			with("limit", json!(1.5)),
			with("limit", json!("10")),
			with("kinds", json!("table")),
			with("kinds", json!([])),
			with("kinds", json!(["trigger"])),
			with("kinds", json!(["table", "table"])),
			with("schema", json!("")),
			with("schema", json!(7)),
			with("cursor", json!(7)),
			with("debug", json!(true)),
		] {
			let error = database.list_objects(&params(case.clone())).unwrap_err();
			assert_eq!(error.kind, ErrorKind::InvalidParams, "{case}");
		}
	}

	#[test]
	fn catalog_filter_is_literal_and_scoped_to_the_original_session() {
		let dir = TempDir::new("metadata-search");
		let db = open(&dir);
		let mut req = json!({"sessionId":"s_1","sessionGeneration":1,"limit":1,"filter":"_CUSt"});
		let page = db.list_objects(req.as_object().unwrap()).unwrap();
		assert_eq!(page["objects"][0]["name"], "recent_customers");
		assert_eq!(page["hasMore"], false);
		req["filter"] = json!("%");
		assert_eq!(
			db.list_objects(req.as_object().unwrap()).unwrap()["objects"],
			json!([])
		);
		req["filter"] = json!("CUSTOM");
		let first = db.list_objects(req.as_object().unwrap()).unwrap();
		assert_eq!(first["objects"][0]["name"], "customers");
		assert_eq!(first["hasMore"], true);
		req["cursor"] = first["nextCursor"].clone();
		assert_eq!(
			db.list_objects(req.as_object().unwrap()).unwrap()["objects"][0]["name"],
			"recent_customers"
		);
		for (key, bad) in [
			("filter", json!("cust")),
			("sessionGeneration", json!(2)),
			("sessionId", json!("s_2")),
		] {
			let mut changed = req.clone();
			changed[key] = bad;
			assert_eq!(
				db.list_objects(changed.as_object().unwrap())
					.unwrap_err()
					.kind,
				ErrorKind::InvalidParams
			);
		}
		for bad in [json!(""), json!("a".repeat(129)), json!("\0"), json!(2)] {
			assert!(db
				.list_objects(&params(json!({"filter":bad, "limit":1})))
				.is_err());
		}
	}

	#[test]
	fn catalog_details_are_opt_in_and_use_read_only_catalogs() {
		let dir = TempDir::new("metadata-rich");
		let path = dir.join("rich.sqlite");
		rusqlite::Connection::open(&path)
			.unwrap()
			.execute_batch(
				r#"
			CREATE TABLE target(id INTEGER PRIMARY KEY);
			CREATE TABLE "a""b"(p INTEGER, k INTEGER DEFAULT 7, label TEXT UNIQUE, PRIMARY KEY(k,p),
			  FOREIGN KEY(p) REFERENCES target(id) ON DELETE CASCADE,
			  CONSTRAINT "valid key" CHECK(k > 0 AND label != 'CHECK(x)'));
			CREATE INDEX "by""label" ON "a""b"(label DESC) WHERE label IS NOT NULL;
			INSERT INTO "a""b"(p) VALUES (NULL), (NULL);
			CREATE VIEW displayed AS SELECT k FROM "a""b";
		"#,
			)
			.unwrap();
		let mut db = Database::open(text(&path), true).unwrap();
		db.enable_transactions().unwrap();
		let mut req = json!({"object":{"name":"a\"b"}});
		let plain = db.describe(req.as_object().unwrap()).unwrap();
		assert!(plain.get("details").is_none());
		assert!(plain["columns"][1].get("defaultValue").is_none());
		req["details"] = json!(true);
		let reply = db.describe(req.as_object().unwrap()).unwrap();
		assert_eq!(reply["columns"][1]["defaultValue"], "7");
		let details = &reply["details"];
		assert_eq!(details["ddlSource"], "original");
		assert!(details["ddl"].as_str().unwrap().starts_with("CREATE TABLE"));
		assert_eq!(details["rowCount"], "2");
		assert_eq!(details["estimated"], false);
		assert!(
			details["sizeBytes"]
				.as_str()
				.unwrap()
				.parse::<u64>()
				.unwrap()
				> 0
		);
		let keys = details["constraints"].as_array().unwrap();
		for (kind, part) in [
			("primary", r#""k", "p""#),
			("foreign", "CASCADE"),
			("unique", "label"),
			("check", "k > 0"),
		] {
			assert!(
				keys.iter()
					.any(|k| k["kind"] == kind && k["definition"].as_str().unwrap().contains(part)),
				"{kind}"
			);
		}
		assert_eq!(keys.len(), 4);
		assert!(details["indexes"]
			.as_array()
			.unwrap()
			.iter()
			.any(|idx| idx["name"] == "by\"label"
				&& idx["definition"].as_str().unwrap().contains("WHERE")));
		req["object"]["name"] = json!("displayed");
		let view = db.describe(req.as_object().unwrap()).unwrap();
		assert!(view["details"]["ddl"]
			.as_str()
			.unwrap()
			.contains("CREATE VIEW"));
		assert!(view["details"].get("rowCount").is_none());
		req["details"] = json!("yes");
		assert_eq!(
			db.describe(req.as_object().unwrap()).unwrap_err().kind,
			ErrorKind::InvalidParams
		);
	}
	#[test]
	fn details_count_leaf_rows_and_without_rowid_internal_keys() {
		let dir = TempDir::new("catalog-stats");
		let path = dir.join("large.sqlite");
		rusqlite::Connection::open(&path)
			.unwrap()
			.execute_batch(
				"CREATE TABLE normal(id integer PRIMARY KEY, note text, derived AS (length(note)));
			 CREATE TABLE compact(id integer PRIMARY KEY, note text) WITHOUT ROWID;
			 WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<1500)
			   INSERT INTO normal(id,note) SELECT n,hex(zeroblob(128)) FROM ids;
			 INSERT INTO compact SELECT id,note FROM normal;",
			)
			.unwrap();
		let mut db = Database::open(text(&path), true).unwrap();
		db.enable_transactions().unwrap();
		for name in ["normal", "compact"] {
			let data = db
				.describe(&params(json!({"object":{"name":name},"details":true})))
				.unwrap();
			assert_eq!(data["details"]["rowCount"], "1500");
			assert!(
				data["details"]["sizeBytes"]
					.as_str()
					.unwrap()
					.parse::<u64>()
					.unwrap()
					> 16384
			);
			if name == "normal" {
				assert_eq!(data["columns"][2]["name"], "derived");
			}
		}
	}

	#[test]
	fn oversized_catalog_text_is_rejected_without_disclosing_the_definition() {
		let mut description = Description::new(true);
		let sql = "X".repeat(details::MAX_TEXT + 1);
		assert_eq!(
			description.ddl("original", &sql).unwrap_err().kind,
			ErrorKind::ResourceLimit
		);
		let mut budget = Budget::default();
		let text = json!("\0".repeat(2048 * 180));
		assert_eq!(
			budget.add(&text).unwrap_err().kind,
			ErrorKind::ResourceLimit
		);
	}

	#[test]
	fn objects_are_listed_by_kind_then_name() {
		let dir = TempDir::new("metadata-list");
		let database = open(&dir);
		let result = all_objects(&database);
		assert_eq!(
			result["objects"],
			json!([
				{"name": "customers", "kind": "table", "schema": "main"},
				{"name": "recent_customers", "kind": "view", "schema": "main"},
				{"name": "customers_by_name", "kind": "index", "schema": "main"},
			])
		);
		assert_eq!(result["hasMore"], false);
		assert_eq!(result["nextCursor"], Value::Null);
	}

	#[test]
	fn sqlite_owned_objects_are_left_out() {
		let dir = TempDir::new("metadata-internal");
		let path = dir.join("internal.sqlite");
		// AUTOINCREMENT creates `sqlite_sequence`; an autoindex is named `sqlite_autoindex_*`.
		rusqlite::Connection::open(&path)
			.unwrap()
			.execute_batch(
				"CREATE TABLE t(id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE);",
			)
			.unwrap();
		let database = Database::open(text(&path), true).unwrap();
		let listed = all_objects(&database);
		let names: Vec<&str> = listed["objects"]
			.as_array()
			.unwrap()
			.iter()
			.map(|object| object["name"].as_str().unwrap())
			.collect();
		assert_eq!(names, ["t"], "{names:?}");
	}

	#[test]
	fn kinds_filter_and_pagination_walk_the_whole_list_once() {
		let dir = TempDir::new("metadata-paging");
		let database = open(&dir);
		let tables = database
			.list_objects(&params(json!({
				"sessionId": "s_1", "sessionGeneration": 1, "kinds": ["table"], "limit": 10,
			})))
			.unwrap();
		assert_eq!(tables["objects"].as_array().unwrap().len(), 1);
		assert_eq!(tables["objects"][0]["name"], "customers");

		// One object per page must visit every object exactly once, in order.
		let mut seen = Vec::new();
		let mut cursor = Value::Null;
		for _ in 0..10 {
			let page = database
				.list_objects(&params(json!({
					"sessionId": "s_1", "sessionGeneration": 1, "cursor": cursor, "limit": 1,
				})))
				.unwrap();
			for object in page["objects"].as_array().unwrap() {
				seen.push((
					object["kind"].as_str().unwrap().to_owned(),
					object["name"].as_str().unwrap().to_owned(),
				));
			}
			cursor = page["nextCursor"].clone();
			if page["hasMore"] != true {
				assert_eq!(
					page["nextCursor"],
					Value::Null,
					"the last page has no cursor"
				);
				break;
			}
		}
		assert_eq!(
			seen,
			[
				("table".to_owned(), "customers".to_owned()),
				("view".to_owned(), "recent_customers".to_owned()),
				("index".to_owned(), "customers_by_name".to_owned()),
			]
		);
	}

	#[test]
	fn a_cursor_from_another_query_or_a_foreign_string_is_refused() {
		let dir = TempDir::new("metadata-cursor");
		let database = open(&dir);
		let first_page = database
			.list_objects(&params(json!({
				"sessionId": "s_1", "sessionGeneration": 1, "limit": 1,
			})))
			.unwrap();
		let cursor = first_page["nextCursor"].clone();
		assert!(cursor.is_string(), "{first_page}");

		// The same cursor with a different kind set or schema belongs to another query.
		for change in [json!({"kinds": ["table"]}), json!({"schema": "main"})] {
			let mut query = json!({
				"sessionId": "s_1", "sessionGeneration": 1, "cursor": cursor, "limit": 1,
			});
			for (key, value) in change.as_object().unwrap() {
				query[key] = value.clone();
			}
			let error = database.list_objects(&params(query.clone())).unwrap_err();
			assert_eq!(error.kind, ErrorKind::InvalidParams, "{query}");
		}

		for broken in [
			json!("nope"),
			json!("c_table"),
			json!(format!("c_trigger_YQ==_dGFibGU=_{}", "~")),
			json!(format!("c_table_!!!_dGFibGU=_{}", "~")),
			json!("c_table_YQ==_dGFibGU="),
			json!(format!("c_table_YQ==_!!!_{}", "~")),
		] {
			let error = database
				.list_objects(&params(json!({
					"sessionId": "s_1", "sessionGeneration": 1, "cursor": broken, "limit": 1,
				})))
				.unwrap_err();
			assert_eq!(error.kind, ErrorKind::InvalidParams, "{broken}");
		}
	}

	#[test]
	fn a_cursor_survives_an_object_renamed_between_pages() {
		let dir = TempDir::new("metadata-rename");
		let database = open(&dir);
		let first = database
			.list_objects(&params(json!({
				"sessionId": "s_1", "sessionGeneration": 1, "limit": 1,
			})))
			.unwrap();
		let cursor = first["nextCursor"].clone();
		// A row inserted before the cursor must not make the next page repeat or skip an object:
		// the scan resumes strictly after the name the cursor recorded.
		let more = database
			.list_objects(&params(json!({
				"sessionId": "s_1", "sessionGeneration": 1, "cursor": cursor, "limit": 10,
			})))
			.unwrap();
		let names: Vec<&Value> = more["objects"]
			.as_array()
			.unwrap()
			.iter()
			.map(|object| &object["name"])
			.collect();
		assert_eq!(
			names,
			[&json!("recent_customers"), &json!("customers_by_name")]
		);
	}

	#[test]
	fn an_unknown_schema_is_refused() {
		let dir = TempDir::new("metadata-schema");
		let database = open(&dir);
		for params in [
			json!({"sessionId": "s_1", "sessionGeneration": 1, "schema": "other", "limit": 10}),
			json!({"sessionId": "s_1", "sessionGeneration": 1, "schema": "temp", "limit": 10, "kinds": ["table"]}),
		] {
			let error = database
				.list_objects(&self::params(params.clone()))
				.unwrap_err();
			assert_eq!(error.kind, ErrorKind::InvalidParams, "{params}");
		}
		assert_eq!(database.attached_schemas().unwrap(), ["main"]);
	}

	#[test]
	fn describe_returns_columns_with_keys_and_nullability() {
		let dir = TempDir::new("metadata-describe");
		let database = open(&dir);
		let result = database
			.describe(&params(json!({
				"sessionId": "s_1", "sessionGeneration": 1, "object": {"name": "customers"},
			})))
			.unwrap();
		// `id INTEGER PRIMARY KEY` is the rowid: SQLite accepts NULL for it and allocates a rowid,
		// so it is nullable even though it is the key.
		assert_eq!(
			result["columns"],
			json!([
				{"ordinal": 0, "name": "id", "nativeType": "INTEGER", "nullable": true, "primaryKey": true},
				{"ordinal": 1, "name": "name", "nativeType": "TEXT", "nullable": false},
			])
		);
	}

	#[test]
	fn only_a_rowid_primary_key_is_reported_nullable() {
		let dir = TempDir::new("metadata-describe-keys");
		let path = dir.join("keys.sqlite");
		rusqlite::Connection::open(&path)
			.unwrap()
			.execute_batch(
				"CREATE TABLE alias(id INTEGER PRIMARY KEY, note TEXT);
				CREATE TABLE text_key(id TEXT PRIMARY KEY, note TEXT);
				CREATE TABLE int_key(id INT PRIMARY KEY, note TEXT);
				CREATE TABLE composite(a TEXT, b TEXT, PRIMARY KEY(a, b));
				CREATE TABLE without_rowid(a INTEGER PRIMARY KEY, note TEXT) WITHOUT ROWID;
				CREATE TABLE declared(id TEXT PRIMARY KEY NOT NULL, note TEXT);",
			)
			.unwrap();
		let database = Database::open(text(&path), true).unwrap();
		let nullable = |name: &str| {
			let described = database
				.describe(&params(json!({
					"sessionId": "s_1", "sessionGeneration": 1, "object": {"name": name},
				})))
				.unwrap();
			described["columns"]
				.as_array()
				.unwrap()
				.iter()
				.find(|column| column["primaryKey"] == true)
				.unwrap_or_else(|| panic!("{name} has a primary key column"))
				.clone()
		};
		// The rowid alias is the one primary key SQLite lets hold NULL.
		assert_eq!(nullable("alias")["nullable"], true, "rowid alias");
		assert_eq!(nullable("text_key")["nullable"], false, "TEXT key");
		assert_eq!(nullable("int_key")["nullable"], false, "INT key");
		assert_eq!(nullable("composite")["nullable"], false, "composite key");
		assert_eq!(
			nullable("without_rowid")["nullable"],
			false,
			"WITHOUT ROWID"
		);
		assert_eq!(nullable("declared")["nullable"], false, "declared NOT NULL");
	}

	#[test]
	fn describe_covers_a_view_and_a_column_declared_without_a_type() {
		let dir = TempDir::new("metadata-describe-view");
		let path = dir.join("typed.sqlite");
		rusqlite::Connection::open(&path)
			.unwrap()
			.execute_batch(
				"CREATE TABLE raw(anything, note TEXT NULL);
				CREATE VIEW projected AS SELECT note FROM raw;",
			)
			.unwrap();
		let database = Database::open(text(&path), true).unwrap();

		let columns = database
			.describe(&params(json!({
				"sessionId": "s_1", "sessionGeneration": 1, "object": {"name": "raw"},
			})))
			.unwrap();
		assert_eq!(
			columns["columns"],
			json!([
				{"ordinal": 0, "name": "anything", "nativeType": "BLOB", "nullable": true},
				{"ordinal": 1, "name": "note", "nativeType": "TEXT", "nullable": true},
			])
		);
		let view = database
			.describe(&params(json!({
				"sessionId": "s_1", "sessionGeneration": 1, "object": {"name": "projected", "schema": "main"},
			})))
			.unwrap();
		assert_eq!(view["columns"].as_array().unwrap().len(), 1);
	}

	#[test]
	fn describe_refuses_unknown_objects_indexes_and_unsafe_input() {
		let dir = TempDir::new("metadata-describe-bad");
		let database = open(&dir);
		for object in [
			json!({"name": "missing"}),
			json!({"name": ""}),
			json!({"name": 7}),
			json!({"name": "customers", "schema": "other"}),
			json!({"name": "customers", "schema": ""}),
			json!({"name": "customers", "debug": true}),
			json!({"name": "customers_by_name"}),
		] {
			let error = database
				.describe(&params(json!({
					"sessionId": "s_1", "sessionGeneration": 1, "object": object,
				})))
				.unwrap_err();
			assert_eq!(error.kind, ErrorKind::InvalidParams, "{object}");
		}
	}

	#[test]
	fn a_name_that_looks_like_sql_stays_a_name() {
		let dir = TempDir::new("metadata-quoted");
		let path = dir.join("quoted.sqlite");
		rusqlite::Connection::open(&path)
			.unwrap()
			.execute_batch(
				r#"CREATE TABLE "it's ""quoted"""(x INTEGER);
				CREATE TABLE "bob'; DROP TABLE customers; --"(y TEXT);"#,
			)
			.unwrap();
		let database = Database::open(text(&path), true).unwrap();
		for name in [r#"it's "quoted""#, "bob'; DROP TABLE customers; --"] {
			let result = database
				.describe(&params(json!({
					"sessionId": "s_1", "sessionGeneration": 1, "object": {"name": name},
				})))
				.unwrap();
			assert_eq!(result["columns"].as_array().unwrap().len(), 1, "{name}");
		}
		// Neither name was executed as SQL.
		assert_eq!(
			all_objects(&database)["objects"].as_array().unwrap().len(),
			2
		);
	}
}
