/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! INFORMATION_SCHEMA respects the authenticated account's catalog visibility.
//! The selected database comes first. Index names are scoped to a table in MySQL.

use super::{invalid, mysql_error, ErrorKind, RpcError};
use crate::metadata::details::{bounded, Description, MAX_NAME, MAX_TEXT};
use crate::metadata::{schema, wants_details};
use crate::remote::{mysql_name, mysql_schema, List};
use crate::worker::MetadataCall;
use futures_util::TryStreamExt;
use serde_json::{json, Map, Value};
use sqlx_core::{query::query, row::Row};
use sqlx_mysql::{MySqlConnection, MySqlRow};

mod details;

const SCHEMAS: &str = "
 SELECT 'schema', SCHEMA_NAME
 FROM information_schema.SCHEMATA
 WHERE SCHEMA_NAME NOT IN ('information_schema','mysql','performance_schema','sys')
 AND LOCATE(CAST(LOWER(CONVERT(? USING utf8mb4)) AS BINARY), CAST(LOWER(SCHEMA_NAME) AS BINARY))>0
 AND (CAST(SCHEMA_NAME AS BINARY) <> CAST(? AS BINARY), CAST(SCHEMA_NAME AS BINARY))
     > (?, CAST(? AS BINARY))
 ORDER BY CAST(SCHEMA_NAME AS BINARY) <> CAST(? AS BINARY), CAST(SCHEMA_NAME AS BINARY)
 LIMIT ?";

const OBJECTS: &str = "
 SELECT kind, object_name FROM (
   SELECT IF(TABLE_TYPE='VIEW','view','table') AS kind, TABLE_NAME AS object_name
     FROM information_schema.TABLES
     WHERE CAST(TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY) AND TABLE_TYPE IN ('BASE TABLE','VIEW')
   UNION ALL
   SELECT 'index', CONCAT(TABLE_NAME,'.',INDEX_NAME)
     FROM information_schema.STATISTICS
     WHERE CAST(TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY) AND SEQ_IN_INDEX=1
 ) objects
 WHERE ((kind='table' AND ?) OR (kind='view' AND ?) OR (kind='index' AND ?))
 AND LOCATE(CAST(LOWER(CONVERT(? USING utf8mb4)) AS BINARY), CAST(LOWER(object_name) AS BINARY))>0
 AND (kind, CAST(object_name AS BINARY)) > (?, CAST(? AS BINARY))
 ORDER BY kind, CAST(object_name AS BINARY) LIMIT ?";

const DESCRIBE: &str = "
 SELECT COLUMN_NAME,COLUMN_TYPE,IS_NULLABLE,COLUMN_KEY,
   IF(?,LEFT(COLUMN_DEFAULT,262145),NULL), IF(?,LEFT(COLUMN_COMMENT,8193),NULL),
   IF(?,EXTRA,NULL), IF(?,LEFT(GENERATION_EXPRESSION,262145),NULL)
 FROM information_schema.COLUMNS
 WHERE CAST(TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY)
 AND CAST(TABLE_NAME AS BINARY)=CAST(? AS BINARY)
 ORDER BY ORDINAL_POSITION LIMIT 4097";

fn visible(name: &str) -> bool {
	mysql_schema(name)
		&& !["mysql", "sys", "information_schema", "performance_schema"]
			.iter()
			.any(|s| name.eq_ignore_ascii_case(s))
}

fn text(row: &MySqlRow, index: usize) -> Result<&str, RpcError> {
	row.try_get_unchecked(index).map_err(mysql_error)
}

pub(super) async fn read(
	client: &mut MySqlConnection,
	database: &str,
	call: MetadataCall,
	params: &Map<String, Value>,
) -> Result<Value, RpcError> {
	if matches!(call, MetadataCall::ListObjects) {
		let list = List::parse(params, database, super::DRIVER)?;
		let count = list.limit as i64 + 1;
		let schemas = list.kinds == ["schema"];
		let rows = if schemas {
			let after_selected = !list.after_name.is_empty() && list.after_name != database;
			query(SCHEMAS)
				.bind(&list.filter)
				.bind(database)
				.bind(after_selected)
				.bind(&list.after_name)
				.bind(database)
				.bind(count)
				.fetch_all(client)
				.await
		} else {
			if !visible(&list.schema) {
				return Err(invalid());
			}
			query(OBJECTS)
				.bind(&list.schema)
				.bind(&list.schema)
				.bind(list.kinds.contains(&"table"))
				.bind(list.kinds.contains(&"view"))
				.bind(list.kinds.contains(&"index"))
				.bind(&list.filter)
				.bind(&list.after_kind)
				.bind(&list.after_name)
				.bind(count)
				.fetch_all(client)
				.await
		}
		.map_err(mysql_error)?;
		let has_more = rows.len() > list.limit;
		let mut objects = Vec::new();
		let mut cursor = None;
		for row in rows.iter().take(list.limit) {
			let kind = text(row, 0)?;
			let name = text(row, 1)?;
			if schemas {
				objects.push(json!({"kind":kind,"name":name}));
			} else {
				objects.push(json!({"kind":kind,"name":name,"schema":list.schema}));
			}
			if has_more && objects.len() == list.limit {
				cursor = Some(list.cursor(kind, name));
			}
		}
		return Ok(json!({"objects":objects,"hasMore":has_more,"nextCursor":cursor}));
	}
	if params.keys().any(|k| {
		!matches!(
			k.as_str(),
			"sessionId" | "sessionGeneration" | "object" | "details"
		)
	}) {
		return Err(invalid());
	}
	let object = params
		.get("object")
		.and_then(Value::as_object)
		.ok_or_else(invalid)?;
	if object
		.keys()
		.any(|k| !matches!(k.as_str(), "schema" | "name"))
	{
		return Err(invalid());
	}
	let name = object
		.get("name")
		.and_then(Value::as_str)
		.filter(|name| mysql_name(name, 64))
		.ok_or_else(invalid)?;
	let database = schema(object, "metadata.describe")?.unwrap_or_else(|| database.to_owned());
	if !visible(&database) {
		return Err(invalid());
	}
	let detailed = wants_details(params)?;
	let mut output = Description::new(detailed);
	let mut lines = Vec::new();
	{
		let mut rows = query(DESCRIBE)
			.bind(detailed)
			.bind(detailed)
			.bind(detailed)
			.bind(detailed)
			.bind(&database)
			.bind(name)
			.fetch(&mut *client);
		while let Some(row) = rows.try_next().await.map_err(mysql_error)? {
			let mut column = json!({"ordinal":output.columns.len(),"name":text(&row,0)?,"nativeType":text(&row,1)?,
				"nullable":text(&row,2)?=="YES","primaryKey":text(&row,3)?=="PRI"});
			if detailed {
				lines.push(details::column(&row, &mut column)?);
			}
			output.column(column)?;
		}
	}
	if output.columns.is_empty() {
		return Err(RpcError::new(ErrorKind::PermissionDenied));
	}
	if detailed {
		details::read(client, &database, name, &mut output, lines).await?;
	}
	output.finish()
}
