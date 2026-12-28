/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

use super::*;

fn request(scope: &Value, extra: Value) -> Value {
	let mut params = scope.clone();
	params
		.as_object_mut()
		.unwrap()
		.extend(extra.as_object().unwrap().clone());
	params
}

fn write_begin(server: &mut Server, key: &Value) -> Value {
	let result = transaction_rpc(
		server,
		"write.begin",
		&request(key, json!({"environment":"test","confirmed":true})),
	);
	assert_eq!(result["result"]["state"], "active", "{result}");
	request(
		key,
		json!({"transactionId":result["result"]["transactionId"]}),
	)
}

fn apply(server: &mut Server, owner: &Value, statements: Value, affected: u64) {
	let reply = transaction_rpc(
		server,
		"write.apply",
		&request(owner, json!({"statements":statements})),
	);
	assert_eq!(
		reply["result"],
		json!({"affectedRows":affected,"transactionId":owner["transactionId"],"statementCount":statements.as_array().unwrap().len()}),
		"{reply}"
	);
}

fn savepoint(server: &mut Server, owner: &Value, action: &str) {
	let reply = transaction_rpc(
		server,
		"write.savepoint",
		&request(owner, json!({"action":action})),
	);
	assert_eq!(
		reply["result"],
		json!({"active":action!="release","transactionId":owner["transactionId"]}),
		"{reply}"
	);
}

fn check_rows(server: &mut Server, key: &Value, expected: Value) {
	let outcome = finish(
		server,
		&query(
			&session(key),
			"SELECT name,note FROM write_probe WHERE id=8173",
		),
	);
	assert_eq!(outcome["state"], "completed", "{outcome}");
	let id = &outcome["resultIds"][0];
	let page = transaction_rpc(
		server,
		"result.fetchPage",
		&json!({"resultId":id,"cursor":null,"limit":10}),
	);
	assert_eq!(page["result"]["rows"], expected, "{page}");
	transaction_rpc(server, "result.release", &json!({"resultId":id}));
}

fn exercise(target: Value) {
	let mut server = Server::new();
	call(&mut server, "runtime.hello", hello_with(RUNTIME_FEATURES));
	let opened = transaction_rpc(&mut server, "connection.open", &target);
	assert_eq!(
		opened["result"]["capabilities"]["readOnly"], true,
		"{opened}"
	);
	let key = request(&session(&opened["result"]), json!({"ownerId":"tab_writer"}));
	for args in [
		json!({"environment":"production","confirmed":true}),
		json!({"environment":"test","confirmed":false}),
		json!({"environment":"development"}),
	] {
		denied(
			&mut server,
			"write.begin",
			&request(&key, args),
			"PERMISSION_DENIED",
		);
	}
	let ro = begin(&mut server, &key);
	let delete = json!([{"sql":"DELETE FROM write_probe WHERE id=8173","expectOne":true}]);
	denied(
		&mut server,
		"write.apply",
		&request(&ro, json!({"statements":delete})),
		"PERMISSION_DENIED",
	);
	transaction_rpc(&mut server, "transaction.rollback", &ro);

	let export = if target["driver"] != "sqlite" {
		let outcome = finish(&mut server, &query(&session(&key), "SELECT 1"));
		let params = request(
			&session(&key),
			json!({
				"executionId":outcome["executionId"], "resultId":outcome["resultIds"][0],
				"cursor":null, "format":"csv"
			}),
		);
		let exported = transaction_rpc(&mut server, "result.export", &params);
		assert!(exported["result"].is_object(), "{exported}");
		Some(params)
	} else {
		None
	};
	let owner = write_begin(&mut server, &key);
	if let Some(params) = export {
		denied(&mut server, "result.export", &params, "INVALID_PARAMS");
		transaction_rpc(
			&mut server,
			"result.release",
			&json!({"resultId":params["resultId"]}),
		);
	}
	denied(
		&mut server,
		"transaction.commit",
		&owner,
		"PERMISSION_DENIED",
	);
	denied(
		&mut server,
		"metadata.listObjects",
		&session(&key),
		"INVALID_PARAMS",
	);
	denied(
		&mut server,
		"query.execute",
		&query(&owner, "SELECT 1"),
		"INVALID_PARAMS",
	);
	denied(
		&mut server,
		"write.apply",
		&request(&owner, json!({"ownerId":"tab_peer","statements":delete})),
		"INVALID_PARAMS",
	);
	denied(
		&mut server,
		"write.savepoint",
		&request(&owner, json!({"action":"rollback"})),
		"INVALID_PARAMS",
	);
	let (insert, update) = match target["driver"].as_str().unwrap() {
		"postgresql" => ("INSERT INTO public.write_probe(id,name,note) VALUES ($1,$2,$3)", r#"UPDATE public."write_probe" SET name=$1 WHERE id=$2 AND "name" COLLATE "C" = $3 AND note IS NULL"#),
		"mysql" => ("INSERT INTO nyala_a.write_probe(id,name,note) VALUES (?,?,?)","UPDATE `write_probe` SET name=? WHERE id=? AND BINARY `name` = BINARY ? AND note IS NULL"),
		_ => ("INSERT INTO main.write_probe(id,name,note) VALUES (?,?,?)",r#"UPDATE "write_probe" SET name=? WHERE id=? AND "name" COLLATE BINARY = ? AND note IS NULL"#),
	};
	let id = json!({"type":"integer","value":"8173"});
	let label = json!({"type":"text","value":"a'; COMMIT; --"});
	let batch = json!([
		{"sql":insert,"bindings":[id,label,{"type":"null","value":""}],"expectOne":true},
		{"sql":update,"bindings":[{"type":"text","value":"after"},id,label],"expectOne":true}
	]);
	apply(&mut server, &owner, batch.clone(), 2);
	savepoint(&mut server, &owner, "create");
	denied(
		&mut server,
		"write.savepoint",
		&request(&owner, json!({"action":"create"})),
		"INVALID_PARAMS",
	);
	apply(&mut server, &owner, delete.clone(), 1);
	savepoint(&mut server, &owner, "rollback");
	savepoint(&mut server, &owner, "release");
	let committed = transaction_rpc(
		&mut server,
		"transaction.commit",
		&request(&owner, json!({"confirmed":true})),
	);
	assert_eq!(committed["result"]["state"], "committed", "{committed}");
	let expected = json!([[{"type":"string","value":"after"},{"type":"null"}]]);
	check_rows(&mut server, &key, expected.clone());

	let owner = write_begin(&mut server, &key);
	let conflict = transaction_rpc(
		&mut server,
		"write.apply",
		&request(
			&owner,
			json!({"statements":[
				{"sql":"UPDATE write_probe SET name='intermediate' WHERE id=8173","expectOne":true},
				{"sql":"DELETE FROM write_probe WHERE id=8173 AND name='stale'","expectOne":true}
			]}),
		),
	);
	assert_eq!(
		conflict["error"]["data"]["kind"], "WRITE_CONFLICT",
		"{conflict}"
	);
	assert_eq!(
		conflict["error"]["data"]["executionRollback"],
		"rolled_back"
	);
	denied(
		&mut server,
		"transaction.commit",
		&request(&owner, json!({"confirmed":true})),
		"INVALID_PARAMS",
	);
	let rolled = transaction_rpc(&mut server, "transaction.rollback", &owner);
	assert_eq!(rolled["result"]["state"], "rolledBack", "{rolled}");
	check_rows(&mut server, &key, expected);

	let owner = write_begin(&mut server, &key);
	apply(&mut server, &owner, delete, 1);
	let committed = transaction_rpc(
		&mut server,
		"transaction.commit",
		&request(&owner, json!({"confirmed":true})),
	);
	assert_eq!(committed["result"]["state"], "committed", "{committed}");
	check_rows(&mut server, &key, json!([]));

	if target["driver"] == "mysql" {
		let owner = write_begin(&mut server, &key);
		denied(
			&mut server,
			"write.apply",
			&request(
				&owner,
				json!({"statements":[{"sql":"INSERT INTO write_denied(id) VALUES(8173)"}]}),
			),
			"PERMISSION_DENIED",
		);
		transaction_rpc(&mut server, "transaction.rollback", &owner);
	}

	let owner = write_begin(&mut server, &key);
	apply(&mut server, &owner, batch, 2);
	assert_eq!(
		transaction_rpc(&mut server, "connection.close", &session(&key))["result"]["closed"],
		true
	);
	let reopened = transaction_rpc(&mut server, "connection.open", &target);
	check_rows(&mut server, &reopened["result"], json!([]));
}

#[test]
fn sqlite_writes() {
	let dir = TempDir::new("write");
	let path = dir.database("a.db");
	rusqlite::Connection::open(&path)
		.unwrap()
		.execute_batch("CREATE TABLE write_probe(id INTEGER PRIMARY KEY,name TEXT,note TEXT)")
		.unwrap();
	exercise(json!({"driver":"sqlite","readOnly":true,"path":text(&path)}));
}

#[test]
#[ignore = "requires NYALA_TEST_PG_FIXTURE"]
fn live_postgres_writes() {
	exercise(crate::postgres::tests::fixture_params());
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_writes() {
	exercise(crate::mysql::tests::fixture("a"));
}

#[test]
fn sqlite_rejects_production() {
	let dir = TempDir::new("write-protect");
	let mut server = negotiated();
	let flags = json!({"environment":"development","confirmed":true});
	let key = start(&mut server, &dir.database("PROD.db"));
	denied(
		&mut server,
		"write.begin",
		&request(&key, flags),
		"PERMISSION_DENIED",
	);
}

#[cfg(unix)]
#[test]
fn sqlite_rejects_replaced_files() {
	let dir = TempDir::new("write-replace");
	let mut server = negotiated();
	let flags = json!({"environment":"development","confirmed":true});
	let path = dir.database("a.db");
	let key = start(&mut server, &path);
	std::fs::rename(&path, dir.join("old.db")).unwrap();
	dir.database("a.db");
	denied(
		&mut server,
		"write.begin",
		&request(&key, flags),
		"PERMISSION_DENIED",
	);
}

#[test]
fn sqlite_rejects_excess_affected_rows_and_cannot_commit_a_failed_batch() {
	let dir = TempDir::new("write-limit");
	let path = dir.database("a.db");
	let db = rusqlite::Connection::open(&path).unwrap();
	db.execute_batch("WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<10001) INSERT INTO customers(name) SELECT 'all' FROM t").unwrap();
	let mut server = negotiated();
	let key = start(&mut server, &path);
	let owner = write_begin(&mut server, &key);
	denied(
		&mut server,
		"write.apply",
		&request(
			&owner,
			json!({"statements":[{"sql":"DELETE FROM customers WHERE name='all'"}]}),
		),
		"RESOURCE_LIMIT",
	);
	denied(
		&mut server,
		"transaction.commit",
		&request(&owner, json!({"confirmed":true})),
		"INVALID_PARAMS",
	);
	transaction_rpc(&mut server, "transaction.rollback", &owner);
	let count: i64 = db
		.query_row(
			"SELECT count(*) FROM customers WHERE name='all'",
			[],
			|row| row.get(0),
		)
		.unwrap();
	assert_eq!(count, 10001);
}

#[test]
fn sqlite_rejects_unnegotiated_bindings_and_malformed_owner_batches() {
	let dir = TempDir::new("write-params");
	let mut server = negotiated();
	let key = start(&mut server, &dir.database("a.db"));
	let owner = write_begin(&mut server, &key);
	let bound = json!([{"sql":"DELETE FROM customers WHERE id=?","bindings":[{"type":"integer","value":"7"}]}]);
	denied(
		&mut server,
		"write.apply",
		&request(&owner, json!({"statements":bound})),
		"PROTOCOL_MISMATCH",
	);
	apply(
		&mut server,
		&owner,
		json!([{"sql":"DELETE FROM customers WHERE id=1"}]),
		1,
	);
	denied(
		&mut server,
		"write.apply",
		&request(&owner, json!({"statements":[]})),
		"INVALID_PARAMS",
	);
	denied(
		&mut server,
		"transaction.commit",
		&request(&owner, json!({"confirmed":true})),
		"INVALID_PARAMS",
	);
	assert_eq!(
		transaction_rpc(&mut server, "transaction.rollback", &owner)["result"]["state"],
		"rolledBack"
	);
}

#[cfg(unix)]
#[test]
fn sqlite_canonical_target_is_checked_for_production_markers() {
	let dir = TempDir::new("write-alias");
	let alias = dir.join("test.db");
	std::os::unix::fs::symlink(dir.database("ＰＲＯＤ.db"), &alias).unwrap();
	let mut server = negotiated();
	let key = start(&mut server, &alias);
	denied(
		&mut server,
		"write.begin",
		&request(&key, json!({"environment":"test","confirmed":true})),
		"PERMISSION_DENIED",
	);
}

#[test]
fn sqlite_schema_conflict_policies_cannot_replace_or_skip_previewed_rows() {
	for policy in ["REPLACE", "IGNORE"] {
		let dir = TempDir::new("write-constraint");
		let path = dir.database("conflicts.db");
		let db = rusqlite::Connection::open(&path).unwrap();
		db.execute_batch(&format!(
			"CREATE TABLE t(id INTEGER PRIMARY KEY, n TEXT UNIQUE ON CONFLICT {policy});
			 INSERT INTO t VALUES (1,'a'),(2,'b');"
		))
		.unwrap();
		let mut server = negotiated();
		let key = start(&mut server, &path);
		for statement in [
			json!({"sql":"UPDATE t SET n='a' WHERE id=2","expectOne":true}),
			json!({"sql":"INSERT INTO t(id,n) VALUES (3,'a')"}),
		] {
			let owner = write_begin(&mut server, &key);
			let reply = transaction_rpc(
				&mut server,
				"write.apply",
				&request(&owner, json!({"statements":[statement]})),
			);
			let error = &reply["error"]["data"];
			assert_eq!(error["sqlState"], "2067", "{policy} {reply}");
			assert_eq!(error["executionRollback"], "rolled_back");
			denied(
				&mut server,
				"transaction.commit",
				&request(&owner, json!({"confirmed":true})),
				"INVALID_PARAMS",
			);
			assert_eq!(
				transaction_rpc(&mut server, "transaction.rollback", &owner)["result"]["state"],
				"rolledBack"
			);
			let rows = db
				.prepare("SELECT id,n FROM t ORDER BY id")
				.unwrap()
				.query_map([], |row| {
					Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
				})
				.unwrap()
				.collect::<Result<Vec<_>, _>>()
				.unwrap();
			assert_eq!(rows, [(1, "a".to_owned()), (2, "b".to_owned())]);
		}
	}
}
