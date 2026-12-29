/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

use super::*;

fn change(driver: &str, params: Value) -> Result<Plan, RpcError> {
	let mut fields = json!({
		"ownerId": "tab_ddl", "schema": "main", "table": "order", "mode": "preview"
	});
	fields
		.as_object_mut()
		.unwrap()
		.extend(params.as_object().unwrap().clone());
	compile(driver, fields.as_object().unwrap())
}

fn column(ty: &str, value: &str) -> Value {
	json!({
		"name": "标题", "type": ty, "nullable": true, "primaryKey": false, "defaultValue": value
	})
}

#[test]
fn literals_and_identifiers_are_quoted_in_the_target_dialect() {
	let add =
		json!({ "operation": "addColumn", "columns": [column("text", "'; DROP TABLE x --")] });
	for driver in ["sqlite", "postgresql", "mysql"] {
		let plan = change(driver, add.clone()).unwrap();
		let expected = if driver == "mysql" {
			"ALTER TABLE `main`.`order` ADD COLUMN `标题` TEXT NULL DEFAULT ('''; DROP TABLE x --')"
				.to_string()
		} else {
			r#"ALTER TABLE "main"."order" ADD COLUMN "标题" TEXT NULL DEFAULT '''; DROP TABLE x --'"#.to_string()
		};
		assert_eq!(plan.sql, expected);
		assert_eq!(plan.reply()["implicitCommit"], driver == "mysql");
		assert_eq!(plan.reply()["destructive"], false);
	}
	for (ty, input, expected) in [
		("integer", "-2", "-2"),
		("bigint", "123", "123"),
		("decimal", "2.04", "2.04"),
		("real", "-0.123", "-0.123"),
		("boolean", "0", "FALSE"),
		("boolean", "true", "TRUE"),
		("varchar", "", "''"),
		("date", "2025-05-09", "'2025-05-09'"),
		("timestamp", "now()", "'now()'"),
	] {
		let plan = change(
			"postgresql",
			json!({
				"operation": "addColumn", "columns": [column(ty, input)]
			}),
		)
		.unwrap();
		assert!(plan.sql.ends_with(&format!("DEFAULT {expected}")));
	}
}

#[test]
fn structural_fields_and_literal_limits_are_checked_before_quoting() {
	for name in [
		"",
		"0name",
		"a.b",
		"a\u{0345}",
		"a\u{202e}",
		"foo\"",
		"x; drop",
		&"列".repeat(22),
	] {
		let params = json!({ "operation": "dropColumn", "name": name });
		assert!(change("sqlite", params).is_err());
	}
	for (ty, text) in [
		("real", "1.5e6"),
		("decimal", "1.0.0"),
		("integer", "-2.0"),
		("integer", "0; DROP TABLE orders"),
		("varchar", "a\\b"),
		("boolean", "TRUE OR 1"),
		("text", "x\n"),
		("text", "x\u{e0001}"),
		("text", "x\u{202e}"),
		("text", &"x".repeat(257)),
		("unknown", "0"),
	] {
		let params = json!({ "operation": "addColumn", "columns": [column(ty, text)] });
		assert!(change("mysql", params).is_err());
	}
	let mut bad_column = column("text", "");
	bad_column["sql"] = json!("extra");
	let mut nullable_pk = column("integer", "0");
	nullable_pk["primaryKey"] = json!(true);
	for params in [
		json!({ "operation": "dropTable", "sql": "DROP TABLE x" }),
		json!({ "operation": "dropTable", "confirmed": false }),
		json!({ "operation": "dropTable", "ownerId": null }),
		json!({ "operation": "unknown" }),
		json!({ "operation": "createTable", "columns": [bad_column] }),
		json!({ "operation": "createTable", "columns": [nullable_pk] }),
		json!({ "operation": "createTable", "columns": [column("text", ""), column("text", "")] }),
		json!({ "operation": "createUnique", "name": "idx", "keys": ["x", "X"] }),
		json!({ "operation": "renameColumn", "name": "x", "newName": "x" }),
		json!({ "operation": "createView", "referenceTable": "order", "keys": ["x"] }),
		json!({ "operation": "changeColumn", "name": "x", "columns": [column("text", "")] }),
		json!({
			"operation": "addForeignKey", "name": "fk", "keys": ["a", "b"],
			"referenceTable": "t", "referenceColumns": ["id"]
		}),
	] {
		assert!(change("postgresql", params).is_err());
	}
}

#[test]
fn bounded_table_definition_and_composite_keys() {
	let mut columns: Vec<_> = (0..32)
		.map(|i| {
			json!({
				"name": format!("c{i}"), "type": "integer", "nullable": false, "primaryKey": i < 2
			})
		})
		.collect();
	let keys: Vec<_> = (0..8)
		.map(|i| {
			json!({
				"name": format!("fk{i}"), "columns": ["c0", "c1"], "referenceTable": "source",
				"referenceColumns": ["a", "b"]
			})
		})
		.collect();
	let mut params = json!({ "operation": "createTable", "columns": columns, "foreignKeys": keys });
	let plan = change("sqlite", params.clone()).unwrap();
	assert!(plan.sql.contains(r#"PRIMARY KEY ("c0", "c1")"#));
	assert!(plan
		.sql
		.contains(r#"FOREIGN KEY ("c0", "c1") REFERENCES "source" ("a", "b")"#));
	params["foreignKeys"][0]["columns"][0] = json!("missing");
	assert!(change("sqlite", params.clone()).is_err());
	params["foreignKeys"] = json!(keys);
	params["foreignKeys"][7]["name"] = json!("fk0");
	assert!(change("sqlite", params.clone()).is_err());
	let mut ninth = keys[0].clone();
	ninth["name"] = json!("fk8");
	params["foreignKeys"] = json!(keys);
	params["foreignKeys"].as_array_mut().unwrap().push(ninth);
	assert!(change("sqlite", params).is_err());
	columns.push(column("text", ""));
	let oversized = json!({ "operation": "createTable", "columns": columns });
	assert_eq!(
		change("sqlite", oversized).err().unwrap().kind,
		ErrorKind::InvalidParams
	);
	let long: Vec<_> = (0..32)
		.map(|i| {
			let mut c = column("text", &"列".repeat(256));
			c["name"] = json!(format!("c{i}"));
			c
		})
		.collect();
	let huge = json!({ "operation": "createTable", "columns": long });
	assert_eq!(
		change("sqlite", huge).err().unwrap().kind,
		ErrorKind::ResourceLimit
	);
}

#[test]
fn reserved_objects_and_unsupported_dialects_are_rejected() {
	for (driver, schema) in [
		("sqlite", "temp"),
		("postgresql", "pg_catalog"),
		("mysql", "mysql"),
		("mysql", "prod_1"),
		("postgresql", "生产"),
		("postgresql", "information_schema"),
	] {
		let result = change(
			driver,
			json!({ "operation": "dropTable", "schema": schema }),
		);
		assert_eq!(result.err().unwrap().kind, ErrorKind::PermissionDenied);
	}
	assert!(change(
		"mysql",
		json!({ "operation": "dropIndex", "name": "PRIMARY" })
	)
	.is_err());
	for params in [
		json!({ "operation": "dropTable", "table": "sqlite_sequence" }),
		json!({ "operation": "createView", "referenceTable": "sqlite_schema", "keys": ["name"] }),
		json!({ "operation": "changeColumn", "name": "标题", "columns": [column("text", "")] }),
		json!({ "operation": "replaceView", "referenceTable": "source", "keys": ["x"] }),
		json!({ "operation": "dropForeignKey", "name": "fk" }),
		json!({
			"operation": "addForeignKey", "name": "fk", "keys": ["x"],
			"referenceTable": "source", "referenceColumns": ["y"]
		}),
	] {
		assert!(change("sqlite", params).is_err());
	}
}
