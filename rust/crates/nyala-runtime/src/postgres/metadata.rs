/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! PostgreSQL metadata with bound parameters and stable keyset pagination.

use serde_json::{json, Map, Value};
use tokio_postgres::{Client, Row};

use super::{invalid, pg_error, ErrorKind, RpcError};
use crate::metadata::{kinds, limit, schema};
use crate::worker::MetadataCall;

const SCHEMAS: &str = r#"
 SELECT 'schema'::text, nspname::text
 FROM pg_catalog.pg_namespace
 WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
 AND has_schema_privilege(oid, 'USAGE')
 AND nspname::text COLLATE "C" > $1::text
 ORDER BY nspname::text COLLATE "C" LIMIT $2"#;

const OBJECTS: &str = r#"
 SELECT kind, name FROM (
   SELECT CASE WHEN c.relkind IN ('r','p','f') THEN 'table'
               WHEN c.relkind IN ('v','m') THEN 'view' ELSE 'index' END AS kind,
          c.relname::text AS name
   FROM pg_catalog.pg_class c
   JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   LEFT JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
   WHERE n.nspname::text = $1 AND c.relkind IN ('r','p','f','v','m','i','I')
     AND has_schema_privilege(n.oid, 'USAGE')
     AND has_table_privilege(COALESCE(i.indrelid, c.oid), 'SELECT')
 ) objects
 WHERE kind = ANY($2::text[]) AND (kind COLLATE "C", name COLLATE "C") > ($3::text, $4::text)
 ORDER BY kind COLLATE "C", name COLLATE "C" LIMIT $5"#;

const DESCRIBE: &str = "
 SELECT a.attname::text, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
        EXISTS (SELECT 1 FROM pg_catalog.pg_constraint p WHERE p.conrelid = c.oid
          AND p.contype = 'p' AND a.attnum = ANY(p.conkey))
 FROM pg_catalog.pg_class c
 JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
 JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
 WHERE n.nspname::text = $1 AND c.relname::text = $2 AND c.relkind IN ('r','p','f','v','m')
   AND has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT')
   AND a.attnum > 0 AND NOT a.attisdropped
 ORDER BY a.attnum LIMIT 1601";

pub(super) struct List {
	scope: Value,
	schema: String,
	kinds: Vec<&'static str>,
	limit: usize,
	after_kind: String,
	after_name: String,
}

impl List {
	pub(super) fn parse(params: &Map<String, Value>) -> Result<Self, RpcError> {
		const METHOD: &str = "metadata.listObjects";
		if params.keys().any(|k| {
			!matches!(
				k.as_str(),
				"sessionId" | "sessionGeneration" | "schema" | "kinds" | "cursor" | "limit"
			)
		}) {
			return Err(invalid());
		}
		let limit = limit(params, METHOD)?;
		let schema = schema(params, METHOD)?.unwrap_or_else(|| "public".to_owned());
		if schema.len() > 63 || schema.contains('\0') {
			return Err(invalid());
		}
		let kinds = if params.get("kinds") == Some(&json!(["schema"])) {
			if params.contains_key("schema") {
				return Err(invalid());
			}
			vec!["schema"]
		} else {
			kinds(params)?
		};
		let scope = json!([
			params.get("sessionId"),
			params.get("sessionGeneration"),
			schema,
			kinds
		]);
		let (after_kind, after_name) = match params.get("cursor") {
			None | Some(Value::Null) => (String::new(), String::new()),
			Some(Value::String(raw)) if raw.len() <= 2048 => {
				let (saved, kind, name): (Value, String, String) =
					serde_json::from_str(raw).map_err(|_| invalid())?;
				if saved != scope
					|| !kinds.contains(&kind.as_str())
					|| name.is_empty()
					|| name.contains('\0')
				{
					return Err(invalid());
				}
				(kind, name)
			}
			_ => return Err(invalid()),
		};
		Ok(Self {
			scope,
			schema,
			kinds,
			limit,
			after_kind,
			after_name,
		})
	}

	pub(super) fn cursor(&self, kind: &str, name: &str) -> String {
		json!([self.scope, kind, name]).to_string()
	}

	async fn list(&self, client: &Client) -> Result<Value, RpcError> {
		let count = self.limit as i64 + 1;
		let schemas = self.kinds == ["schema"];
		let rows = if schemas {
			client.query(SCHEMAS, &[&self.after_name, &count]).await
		} else {
			client
				.query(
					OBJECTS,
					&[
						&self.schema,
						&self.kinds,
						&self.after_kind,
						&self.after_name,
						&count,
					],
				)
				.await
		}
		.map_err(pg_error)?;
		let has_more = rows.len() > self.limit;
		let mut objects = Vec::new();
		let mut cursor = None;
		for row in rows.iter().take(self.limit) {
			let kind: &str = row.try_get(0).map_err(pg_error)?;
			let name: &str = row.try_get(1).map_err(pg_error)?;
			if schemas {
				objects.push(json!({"kind":kind,"name":name}));
			} else {
				objects.push(json!({"kind":kind,"name":name,"schema":self.schema}));
			}
			if has_more && objects.len() == self.limit {
				cursor = Some(self.cursor(kind, name));
			}
		}
		Ok(json!({"objects":objects,"hasMore":has_more,"nextCursor":cursor}))
	}
}

fn column(index: usize, row: &Row) -> Result<Value, RpcError> {
	let name: &str = row.try_get(0).map_err(pg_error)?;
	let native: &str = row.try_get(1).map_err(pg_error)?;
	let nullable: bool = row.try_get(2).map_err(pg_error)?;
	let primary: bool = row.try_get(3).map_err(pg_error)?;
	Ok(
		json!({"ordinal":index,"name":name,"nativeType":native,"nullable":nullable,"primaryKey":primary}),
	)
}

pub(super) async fn read(
	client: &Client,
	call: MetadataCall,
	params: &Map<String, Value>,
) -> Result<Value, RpcError> {
	if matches!(call, MetadataCall::ListObjects) {
		return List::parse(params)?.list(client).await;
	}
	if params
		.keys()
		.any(|k| !matches!(k.as_str(), "sessionId" | "sessionGeneration" | "object"))
	{
		return Err(invalid());
	}
	let object = params
		.get("object")
		.and_then(Value::as_object)
		.ok_or_else(invalid)?;
	if object
		.keys()
		.any(|key| !matches!(key.as_str(), "schema" | "name"))
	{
		return Err(invalid());
	}
	let schema = schema(object, "metadata.describe")?.unwrap_or_else(|| "public".to_owned());
	let name = object
		.get("name")
		.and_then(Value::as_str)
		.filter(|name| !name.is_empty())
		.ok_or_else(invalid)?;
	if schema.contains('\0') || name.contains('\0') || schema.len() > 63 || name.len() > 63 {
		return Err(invalid());
	}
	let rows = client
		.query(DESCRIBE, &[&schema, &name])
		.await
		.map_err(pg_error)?;
	if rows.is_empty() {
		return Err(RpcError::new(ErrorKind::PermissionDenied));
	}
	if rows.len() > 1600 {
		return Err(RpcError::new(ErrorKind::ResourceLimit));
	}
	let columns = rows
		.iter()
		.enumerate()
		.map(|(index, row)| column(index, row))
		.collect::<Result<Vec<_>, _>>()?;
	Ok(json!({"columns":columns}))
}
