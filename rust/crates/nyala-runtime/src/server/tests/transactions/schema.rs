/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

use super::*;

fn request(scope: &Value, change: Value) -> Value {
	let mut args = scope.clone();
	args.as_object_mut()
		.unwrap()
		.extend(change.as_object().unwrap().clone());
	args
}

fn preview(server: &mut Server, scope: &Value, change: Value) -> Value {
	let mut args = request(scope, change);
	let reply = transaction_rpc(server, "schema.change", &args);
	assert_eq!(reply["result"]["state"], "preview", "{reply}");
	assert!(!reply["result"]["sql"].as_str().unwrap().is_empty());
	args["mode"] = json!("apply");
	args["environment"] = json!("test");
	args["confirmed"] = json!(true);
	args["expectedSql"] = reply["result"]["sql"].clone();
	args
}

fn apply(server: &mut Server, scope: &Value, change: Value) {
	let args = preview(server, scope, change);
	let applied = transaction_rpc(server, "schema.change", &args);
	assert_eq!(applied["result"]["state"], "applied", "{applied}");
	assert_eq!(applied["result"]["sql"], args["expectedSql"]);
}

fn exercise(target: Value, schema: &str) {
	let mut server = Server::new();
	call(&mut server, "runtime.hello", hello_with(RUNTIME_FEATURES));
	let opened = transaction_rpc(&mut server, "connection.open", &target);
	assert_eq!(
		opened["result"]["capabilities"]["readOnly"], true,
		"{opened}"
	);
	let key = request(
		&session(&opened["result"]),
		json!({ "ownerId": "tab_schema" }),
	);
	let parent = request(
		&key,
		json!({ "schema": schema, "mode": "preview", "table": "ddl_parent" }),
	);
	let child = request(&parent, json!({ "table": "ddl_child" }));
	let view = request(&parent, json!({ "table": "ddl_view" }));
	let create = json!({ "operation": "createTable", "columns": [
		{ "name": "id", "type": "integer", "nullable": false, "primaryKey": true },
		{
			"name": "label", "type": "varchar", "nullable": true,
			"primaryKey": false, "defaultValue": "O'Reilly; DROP TABLE fake"
		}
	] });
	let args = preview(&mut server, &parent, create.clone());
	let generation = args["sessionGeneration"].as_u64().unwrap();
	denied(
		&mut server,
		"schema.change",
		&request(&args, json!({ "sessionGeneration": generation + 1 })),
		"INVALID_SESSION",
	);
	let outside = match target["driver"].as_str().unwrap() {
		"postgresql" => preview(
			&mut server,
			&parent,
			request(&create, json!({ "schema": "public" })),
		),
		"mysql" => request(&parent, request(&create, json!({ "schema": "nyala_a" }))),
		_ => request(&parent, request(&create, json!({ "schema": "temp" }))),
	};
	denied(&mut server, "schema.change", &outside, "PERMISSION_DENIED");
	for bad in [
		json!({ "confirmed": false }),
		json!({ "environment": "production" }),
		json!({ "table": "different" }),
		json!({ "expectedSql": "DROP TABLE ddl_parent" }),
	] {
		denied(
			&mut server,
			"schema.change",
			&request(&args, bad),
			"PERMISSION_DENIED",
		);
	}
	let tx = begin(&mut server, &key);
	denied(&mut server, "schema.change", &args, "INVALID_PARAMS");
	transaction_rpc(&mut server, "transaction.rollback", &tx);
	apply(&mut server, &parent, create.clone());
	let describe = request(
		&session(&key),
		json!({
			"object": { "schema": schema, "name": "ddl_parent" }
		}),
	);
	let fresh = transaction_rpc(&mut server, "metadata.describe", &describe);
	assert_eq!(fresh["result"]["columns"][1]["name"], "label", "{fresh}");
	if target["driver"] == "postgresql" {
		let bad = preview(
			&mut server,
			&parent,
			json!({
				"operation": "dropForeignKey", "name": "ddl_parent_pkey"
			}),
		);
		denied(&mut server, "schema.change", &bad, "PERMISSION_DENIED");
	}
	if target["driver"] == "mysql" {
		let bad = preview(
			&mut server,
			&parent,
			json!({
				"operation": "changeColumn", "name": "id",
				"columns": [{ "name": "id", "type": "bigint", "nullable": false, "primaryKey": false }]
			}),
		);
		denied(&mut server, "schema.change", &bad, "PERMISSION_DENIED");
	}
	let duplicate = transaction_rpc(&mut server, "schema.change", &args);
	assert!(duplicate["error"].is_object());
	assert!(!duplicate.to_string().contains("Reilly"));
	if target["driver"] != "mysql" {
		assert_eq!(
			duplicate["error"]["data"]["executionRollback"],
			"rolled_back"
		);
	}
	let fk = json!({
		"name": "fk_parent", "columns": ["owner"],
		"referenceTable": "ddl_parent", "referenceColumns": ["id"]
	});
	let mut create_child = json!({ "operation": "createTable", "columns": [
		{ "name": "owner", "type": "integer", "nullable": true, "primaryKey": false }
	] });
	if target["driver"] == "sqlite" {
		create_child["foreignKeys"] = json!([fk]);
	}
	apply(&mut server, &child, create_child);
	if target["driver"] != "sqlite" {
		apply(
			&mut server,
			&child,
			json!({
				"operation": "addForeignKey", "name": "fk_parent", "keys": ["owner"],
				"referenceTable": "ddl_parent", "referenceColumns": ["id"]
			}),
		);
		apply(
			&mut server,
			&child,
			json!({ "operation": "dropForeignKey", "name": "fk_parent" }),
		);
	}
	apply(
		&mut server,
		&parent,
		json!({
			"operation": "addColumn",
			"columns": [{ "name": "note", "type": "text", "nullable": true, "primaryKey": false }]
		}),
	);
	apply(
		&mut server,
		&parent,
		json!({ "operation": "renameColumn", "name": "note", "newName": "updated" }),
	);
	let fresh = transaction_rpc(&mut server, "metadata.describe", &describe);
	assert_eq!(fresh["result"]["columns"][2]["name"], "updated", "{fresh}");
	if target["driver"] != "sqlite" {
		apply(
			&mut server,
			&parent,
			json!({
				"operation": "changeColumn", "name": "updated",
				"columns": [{
					"name": "updated", "type": "varchar", "nullable": true,
					"primaryKey": false, "defaultValue": "x"
				}]
			}),
		);
	}
	apply(
		&mut server,
		&parent,
		json!({ "operation": "dropColumn", "name": "updated" }),
	);
	for kind in ["createIndex", "createUnique"] {
		apply(
			&mut server,
			&parent,
			json!({ "operation": kind, "name": "ix_label", "keys": ["label"] }),
		);
		let drop = json!({ "operation": "dropIndex", "name": "ix_label" });
		let wrong = preview(&mut server, &child, drop.clone());
		assert!(transaction_rpc(&mut server, "schema.change", &wrong)["error"].is_object());
		apply(&mut server, &parent, drop);
	}
	apply(
		&mut server,
		&view,
		json!({ "operation": "createView", "referenceTable": "ddl_parent", "keys": ["id"] }),
	);
	if target["driver"] != "sqlite" {
		apply(
			&mut server,
			&view,
			json!({
				"operation": "replaceView", "referenceTable": "ddl_parent", "keys": ["id", "label"]
			}),
		);
	}
	apply(&mut server, &view, json!({ "operation": "dropView" }));
	apply(&mut server, &child, json!({ "operation": "dropTable" }));
	apply(
		&mut server,
		&parent,
		json!({ "operation": "renameTable", "newName": "ddl_renamed" }),
	);
	apply(
		&mut server,
		&parent,
		json!({ "operation": "dropTable", "table": "ddl_renamed" }),
	);
	let outcome = finish(&mut server, &query(&session(&key), "SELECT 1"));
	assert_eq!(outcome["state"], "completed", "{outcome}");
}

#[test]
fn sqlite_schema_roundtrip() {
	let dir = TempDir::new("schema");
	exercise(
		json!({
			"driver": "sqlite", "readOnly": true, "path": text(&dir.database("a.db"))
		}),
		"main",
	);
}

#[test]
#[ignore = "requires NYALA_TEST_PG_FIXTURE"]
fn live_postgres_schema_roundtrip() {
	exercise(crate::postgres::tests::fixture_params(), "nyala_ddl");
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_schema_roundtrip() {
	let mut target = crate::mysql::tests::fixture("a");
	target["database"] = json!("nyala_ddl");
	exercise(target, "nyala_ddl");
}

fn sqlite_scope(server: &mut Server, path: &std::path::Path) -> Value {
	let key = start(server, path);
	request(
		&key,
		json!({ "mode": "preview", "schema": "main", "table": "customers" }),
	)
}

#[test]
fn sqlite_protects_a_unique_index_serving_as_a_parent_key() {
	let dir = TempDir::new("schema-parent-index");
	let path = dir.database("fixture.db");
	let db = rusqlite::Connection::open(&path).unwrap();
	db.execute_batch(
		"PRAGMA foreign_keys=ON;
		 CREATE UNIQUE INDEX key_name ON customers(name);
		 CREATE TABLE child(n TEXT REFERENCES Customers(NAME))",
	)
	.unwrap();
	let mut server = negotiated();
	let scope = sqlite_scope(&mut server, &path);
	let drop = json!({ "operation": "dropIndex", "name": "KEY_NAME" });
	let args = preview(&mut server, &scope, drop);
	denied(&mut server, "schema.change", &args, "PERMISSION_DENIED");
	let count: i64 = db
		.query_row(
			"SELECT count(*) FROM main.sqlite_schema WHERE type='index' AND name='key_name'",
			[],
			|r| r.get(0),
		)
		.unwrap();
	assert_eq!(count, 1);
	db.execute("INSERT INTO child(n) VALUES ('Ada')", [])
		.unwrap();
	assert!(!db
		.prepare("PRAGMA foreign_key_check(child)")
		.unwrap()
		.exists([])
		.unwrap());
	apply(
		&mut server,
		&scope,
		json!({
			"operation": "dropIndex", "name": "customers_by_name"
		}),
	);
}

#[test]
fn sqlite_rejects_cascading_drops_and_rolls_back_unresolved_dependencies() {
	let dir = TempDir::new("schema-dependencies");
	let path = dir.database("fixture.db");
	let db = rusqlite::Connection::open(&path).unwrap();
	db.execute_batch(
		"CREATE TABLE child(id INTEGER REFERENCES customers(id) ON DELETE CASCADE);
		 INSERT INTO child VALUES (1)",
	)
	.unwrap();
	let mut server = negotiated();
	let scope = sqlite_scope(&mut server, &path);
	let drop = preview(&mut server, &scope, json!({ "operation": "dropTable" }));
	denied(&mut server, "schema.change", &drop, "PERMISSION_DENIED");
	let id: i64 = db
		.query_row("SELECT id FROM child", [], |r| r.get(0))
		.unwrap();
	assert_eq!(id, 1);

	let foreign_key = |parent: &str, column: &str| {
		json!({
			"operation": "createTable", "table": "broken",
			"columns": [{ "name": "id", "type": "integer", "nullable": true, "primaryKey": false }],
			"foreignKeys": [{
				"name": "fk_test", "columns": ["id"],
				"referenceTable": parent, "referenceColumns": [column]
			}]
		})
	};
	for invalid in [
		foreign_key("missing", "id"),
		foreign_key("customers", "name"),
		json!({
			"operation": "createView", "table": "broken", "referenceTable": "customers",
			"keys": ["missing"]
		}),
	] {
		let args = preview(&mut server, &scope, invalid);
		let reply = transaction_rpc(&mut server, "schema.change", &args);
		assert_eq!(
			reply["error"]["data"]["executionRollback"], "rolled_back",
			"{reply}"
		);
		let count: i64 = db
			.query_row(
				"SELECT count(*) FROM sqlite_schema WHERE name='broken'",
				[],
				|r| r.get(0),
			)
			.unwrap();
		assert_eq!(count, 0);
	}
}

#[test]
fn sqlite_lock_timeout_does_not_replay_and_preserves_the_reader() {
	let dir = TempDir::new("schema-busy");
	let path = dir.database("fixture.db");
	let mut server = negotiated();
	let scope = sqlite_scope(&mut server, &path);
	let change = json!({ "operation": "createIndex", "name": "ix_owner", "keys": ["name"] });
	let args = preview(&mut server, &scope, change.clone());
	let db = rusqlite::Connection::open(&path).unwrap();
	db.execute_batch("BEGIN IMMEDIATE").unwrap();
	denied(&mut server, "schema.change", &args, "QUERY_TIMEOUT");
	db.execute_batch("ROLLBACK").unwrap();
	let result = finish(&mut server, &query(&session(&scope), "SELECT 1"));
	assert_eq!(result["state"], "completed");
	apply(&mut server, &scope, change);
}

#[test]
fn sqlite_active_cursor_and_production_paths_cannot_authorize_ddl() {
	let dir = TempDir::new("schema-target");
	let mut server = negotiated();
	let prod = sqlite_scope(&mut server, &dir.database("PROD.db"));
	let change = json!({ "operation": "dropIndex", "name": "customers_by_name" });
	denied(
		&mut server,
		"schema.change",
		&request(&prod, change.clone()),
		"PERMISSION_DENIED",
	);
	let path = dir.database("a.db");
	let scope = sqlite_scope(&mut server, &path);
	let args = preview(&mut server, &scope, change);
	let result = finish(
		&mut server,
		&query(&session(&scope), "SELECT * FROM customers"),
	);
	denied(&mut server, "schema.change", &args, "INVALID_PARAMS");
	transaction_rpc(
		&mut server,
		"result.release",
		&json!({ "resultId": result["resultIds"][0] }),
	);
	#[cfg(unix)]
	{
		std::fs::rename(&path, dir.join("previous.db")).unwrap();
		dir.database("a.db");
		denied(&mut server, "schema.change", &args, "PERMISSION_DENIED");
	}
}
