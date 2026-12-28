/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! Assemble a display-only definition from INFORMATION_SCHEMA. Reading only
//! visible columns avoids obtaining a full table definition under column grants.

use super::{
	bounded, mysql_error, query, text, Description, ErrorKind, MySqlConnection, MySqlRow, Row,
	RpcError, TryStreamExt, Value, MAX_NAME, MAX_TEXT,
};
use crate::metadata::details::too_large;
use serde_json::json;
use std::collections::BTreeMap;

const TABLE: &str = "
 SELECT t.TABLE_TYPE,t.TABLE_COMMENT,CAST(t.TABLE_ROWS AS CHAR),CAST(t.DATA_LENGTH AS CHAR),
        LEFT(v.VIEW_DEFINITION,262145)
 FROM information_schema.TABLES t
 LEFT JOIN information_schema.VIEWS v ON BINARY t.TABLE_SCHEMA=BINARY v.TABLE_SCHEMA
   AND BINARY t.TABLE_NAME=BINARY v.TABLE_NAME
 WHERE BINARY t.TABLE_SCHEMA=BINARY ? AND BINARY t.TABLE_NAME=BINARY ?
 LIMIT 1";

const INDEXES: &str = "
 SELECT INDEX_NAME, CAST(NON_UNIQUE AS CHAR), INDEX_TYPE, COLUMN_NAME,
        LEFT(EXPRESSION,262145), COLLATION, CAST(SUB_PART AS CHAR)
 FROM information_schema.STATISTICS
 WHERE BINARY TABLE_SCHEMA=BINARY ? AND BINARY TABLE_NAME=BINARY ?
 ORDER BY BINARY INDEX_NAME, SEQ_IN_INDEX LIMIT 4097";

const REFERENCES: &str = "
 SELECT k.CONSTRAINT_NAME,k.COLUMN_NAME,k.REFERENCED_TABLE_SCHEMA,
        k.REFERENCED_TABLE_NAME,k.REFERENCED_COLUMN_NAME,r.UPDATE_RULE,r.DELETE_RULE,
        t.COLUMN_NAME
 FROM information_schema.KEY_COLUMN_USAGE k
 JOIN information_schema.REFERENTIAL_CONSTRAINTS r
   ON BINARY k.CONSTRAINT_SCHEMA=BINARY r.CONSTRAINT_SCHEMA
   AND BINARY k.TABLE_NAME=BINARY r.TABLE_NAME AND BINARY k.CONSTRAINT_NAME=BINARY r.CONSTRAINT_NAME
 LEFT JOIN information_schema.COLUMNS t
   ON BINARY k.REFERENCED_TABLE_SCHEMA=BINARY t.TABLE_SCHEMA
   AND BINARY k.REFERENCED_TABLE_NAME=BINARY t.TABLE_NAME AND BINARY k.REFERENCED_COLUMN_NAME=BINARY t.COLUMN_NAME
 WHERE BINARY k.TABLE_SCHEMA=BINARY ? AND BINARY k.TABLE_NAME=BINARY ?
   AND k.REFERENCED_TABLE_NAME IS NOT NULL
 ORDER BY BINARY k.CONSTRAINT_NAME,k.ORDINAL_POSITION LIMIT 4097";

const CHECKS: &str = "
 SELECT c.CONSTRAINT_NAME, LEFT(k.CHECK_CLAUSE,262145), c.ENFORCED
 FROM information_schema.TABLE_CONSTRAINTS c
 JOIN information_schema.CHECK_CONSTRAINTS k
   ON BINARY c.CONSTRAINT_SCHEMA=BINARY k.CONSTRAINT_SCHEMA AND BINARY c.CONSTRAINT_NAME=BINARY k.CONSTRAINT_NAME
 WHERE BINARY c.TABLE_SCHEMA=BINARY ? AND BINARY c.TABLE_NAME=BINARY ?
   AND c.CONSTRAINT_TYPE='CHECK'
 ORDER BY BINARY c.CONSTRAINT_NAME LIMIT 1025";

fn optional(row: &MySqlRow, index: usize) -> Result<Option<&str>, RpcError> {
	row.try_get_unchecked(index).map_err(mysql_error)
}

fn quote(name: &str) -> String {
	format!("`{}`", name.replace('`', "``"))
}

fn literal(s: &str) -> String {
	format!("'{}'", s.replace('\\', "\\\\").replace('\'', "''"))
}

pub(super) fn column(row: &MySqlRow, value: &mut Value) -> Result<String, RpcError> {
	let mut line = format!("{} {}", quote(text(row, 0)?), text(row, 1)?);
	let extra = text(row, 6)?;
	if let Some(expression) = optional(row, 7)?.filter(|s| !s.is_empty()) {
		let kind = if extra.contains("STORED GENERATED") {
			"STORED"
		} else {
			"VIRTUAL"
		};
		line.push_str(&format!(
			" GENERATED ALWAYS AS ({}) {kind}",
			bounded(expression, MAX_TEXT)?
		));
	}
	if text(row, 2)? == "NO" {
		line.push_str(" NOT NULL");
	}
	if let Some(default) = optional(row, 4)? {
		value["defaultValue"] = json!(bounded(default, MAX_TEXT)?);
		let expression = if extra.contains("DEFAULT_GENERATED") {
			default.to_owned()
		} else {
			literal(default)
		};
		line.push_str(&format!(" DEFAULT {expression}"));
	}
	if extra.contains("auto_increment") {
		line.push_str(" AUTO_INCREMENT");
	}
	if let Some(comment) = optional(row, 5)?.filter(|s| !s.is_empty()) {
		value["comment"] = json!(bounded(comment, MAX_NAME)?);
		line.push_str(&format!(" COMMENT {}", literal(comment)));
	}
	Ok(line)
}

pub(super) async fn read(
	client: &mut MySqlConnection,
	schema: &str,
	table: &str,
	output: &mut Description,
	mut lines: Vec<String>,
) -> Result<(), RpcError> {
	let info = query(TABLE)
		.bind(schema)
		.bind(table)
		.fetch_optional(&mut *client)
		.await
		.map_err(mysql_error)?
		.ok_or_else(|| RpcError::new(ErrorKind::PermissionDenied))?;
	let name = format!("{}.{}", quote(schema), quote(table));
	if text(&info, 0)? == "VIEW" {
		// VIEW_DEFINITION is NULL or omitted when the account lacks SHOW VIEW.
		if let Some(body) = optional(&info, 4)?.filter(|s| !s.is_empty()) {
			output.ddl("reconstructed", &format!("CREATE VIEW {name} AS\n{body};"))?;
		}
		return Ok(());
	}
	let comment = text(&info, 1)?;
	output.comment(comment)?;
	let count = optional(&info, 2)?.and_then(|s| s.parse().ok());
	let bytes = optional(&info, 3)?.and_then(|s| s.parse().ok());
	output.statistics(count, true, bytes);
	indexes(client, schema, table, output, &mut lines).await?;
	references(client, schema, table, output, &mut lines).await?;
	let mut checks = query(CHECKS).bind(schema).bind(table).fetch(client);
	while let Some(row) = checks.try_next().await.map_err(mysql_error)? {
		let name = text(&row, 0)?;
		let enabled = if text(&row, 2)? == "NO" {
			" NOT ENFORCED"
		} else {
			""
		};
		let definition = format!("CHECK ({}){enabled}", text(&row, 1)?);
		output.constraint(name, "check", &definition)?;
		lines.push(format!("CONSTRAINT {} {definition}", quote(name)));
	}
	let options = if comment.is_empty() {
		String::new()
	} else {
		format!(" COMMENT {}", literal(comment))
	};
	output.ddl(
		"reconstructed",
		&format!(
			"CREATE TABLE {name} (\n  {}\n){options};",
			lines.join(",\n  ")
		),
	)
}

#[derive(Default)]
struct Index {
	unique: bool,
	fields: Vec<String>,
	prefix: &'static str,
}

async fn indexes(
	client: &mut MySqlConnection,
	schema: &str,
	table: &str,
	output: &mut Description,
	lines: &mut Vec<String>,
) -> Result<(), RpcError> {
	let mut indexes = BTreeMap::<String, Index>::new();
	let mut rows = query(INDEXES).bind(schema).bind(table).fetch(client);
	let mut bytes = 0;
	let mut count = 0;
	while let Some(row) = rows.try_next().await.map_err(mysql_error)? {
		count += 1;
		if count > 4096 {
			return Err(too_large());
		}
		let name = text(&row, 0)?;
		let index = indexes.entry(name.to_owned()).or_default();
		index.unique = text(&row, 1)? == "0";
		index.prefix = match text(&row, 2)? {
			"SPATIAL" => "SPATIAL ",
			"FULLTEXT" => "FULLTEXT ",
			_ if index.unique => "UNIQUE ",
			_ => "",
		};
		let mut field = match (optional(&row, 3)?, optional(&row, 4)?) {
			(Some(column), _) => quote(column),
			(_, Some(expression)) => format!("({expression})"),
			_ => return Err(RpcError::new(ErrorKind::PermissionDenied)),
		};
		if let Some(len) = optional(&row, 6)? {
			field.push_str(&format!("({len})"));
		}
		if optional(&row, 5)? == Some("D") {
			field.push_str(" DESC");
		}
		bytes += field.len();
		if bytes > MAX_TEXT {
			return Err(too_large());
		}
		index.fields.push(field);
	}
	for (name, index) in indexes {
		let fields = index.fields.join(", ");
		let definition = if name == "PRIMARY" {
			let definition = format!("PRIMARY KEY ({fields})");
			output.constraint(&name, "primary", &definition)?;
			definition
		} else {
			let definition = format!("{}KEY {} ({fields})", index.prefix, quote(&name));
			if index.unique {
				output.constraint(&name, "unique", &definition)?;
			}
			definition
		};
		output.index(&name, index.unique, &definition)?;
		lines.push(definition);
	}
	Ok(())
}

#[derive(Default)]
struct Reference {
	target: String,
	source: Vec<String>,
	columns: Vec<String>,
	actions: String,
	hidden: bool,
}

async fn references(
	client: &mut MySqlConnection,
	schema: &str,
	table: &str,
	output: &mut Description,
	lines: &mut Vec<String>,
) -> Result<(), RpcError> {
	let mut references = BTreeMap::<String, Reference>::new();
	let mut rows = query(REFERENCES).bind(schema).bind(table).fetch(client);
	let mut count = 0;
	while let Some(row) = rows.try_next().await.map_err(mysql_error)? {
		count += 1;
		if count > 4096 {
			return Err(too_large());
		}
		let entry = references.entry(text(&row, 0)?.to_owned()).or_default();
		if optional(&row, 7)?.is_none() {
			entry.hidden = true;
			continue;
		}
		entry.source.push(quote(text(&row, 1)?));
		entry.target = format!("{}.{}", quote(text(&row, 2)?), quote(text(&row, 3)?));
		entry.columns.push(quote(text(&row, 4)?));
		entry.actions = format!("ON UPDATE {} ON DELETE {}", text(&row, 5)?, text(&row, 6)?);
	}
	for (name, entry) in references {
		if entry.hidden {
			continue;
		}
		let definition = format!(
			"FOREIGN KEY ({}) REFERENCES {} ({}) {}",
			entry.source.join(", "),
			entry.target,
			entry.columns.join(", "),
			entry.actions
		);
		output.constraint(&name, "foreign", &definition)?;
		lines.push(format!("CONSTRAINT {} {definition}", quote(&name)));
	}
	Ok(())
}
