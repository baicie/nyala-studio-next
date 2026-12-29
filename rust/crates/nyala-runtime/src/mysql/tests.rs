/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

use super::*;

fn params() -> Value {
	json!({"driver":"mysql","readOnly":true,"host":"127.0.0.1","port":3306,
		"user":"reader","database":"books","sslMode":"disable"})
}

#[test]
fn mysql_targets_use_explicit_tcp_and_enforce_identifier_limits() {
	let input = params();
	assert!(options(input.as_object().unwrap(), false).is_ok());
	for (key, value) in [
		("readOnly", json!(false)),
		("host", json!("localhost")),
		("host", json!("127.0.0.2")),
		("host", json!("/tmp/mysql.sock")),
		("sslMode", json!("prefer")),
		("user", json!("x".repeat(33))),
		("user", json!("👋")),
		("database", json!("invalid.name")),
		("database", json!("a/dir")),
		("database", json!("a\\b")),
		("database", json!("name ")),
		("database", json!("a".repeat(65))),
		("password", json!("a\0")),
		("password", json!("a".repeat(4097))),
		("profileId", json!("p1")),
		("socket", json!("/tmp/mysql.sock")),
	] {
		let mut invalid = input.clone();
		invalid[key] = value;
		assert!(
			options(invalid.as_object().unwrap(), false).is_err(),
			"{key}"
		);
	}
	let mut valid = input;
	valid["user"] = json!("名".repeat(32));
	valid["database"] = json!("书".repeat(64));
	valid["host"] = json!("db.example.org");
	valid["sslMode"] = json!("verify-full");
	assert!(options(valid.as_object().unwrap(), true).is_ok());
}

#[test]
fn mysql_allows_only_read_queries_in_the_pinned_dialect() {
	for sql in [
		"SELECT 1;",
		"SELECT 'a; -- /* !' AS literal",
		"SELECT `a``b` FROM `my db`.`t`",
		"SELECT '/*! not code */'",
		"SELECT 'a\\'b'",
		"SELECT /* plain */ 1 # tail",
		"WITH c AS (SELECT 1 AS n) SELECT n FROM c",
		"SELECT SLEEP(20)",
		"SELECT DATABASE(), CONNECTION_ID()",
		"SELECT count(*) FROM events WHERE id > 0",
		"SELECT 1 UNION ALL SELECT 2",
	] {
		assert!(validate(sql).is_ok(), "{sql}");
	}
	for sql in [
		"SET autocommit=0",
		"START TRANSACTION READ WRITE",
		"BEGIN",
		"COMMIT",
		"SELECT @@session.sql_mode",
		"SELECT @a := 1",
		"SELECT 1 INTO @x",
		"SELECT * FROM t FOR UPDATE",
		"SELECT * FROM t LOCK IN SHARE MODE",
		"SELECT * FROM t FOR SHARE",
		"SELECT 1; DELETE FROM t",
		"SELECT 1 INTO OUTFILE '/tmp/x'",
		"SELECT 1 INTO DUMPFILE '/tmp/x'",
		"SELECT 1 /*!50000 INTO OUTFILE 'x' */",
		"SELECT 1 /*M!100000 ; UPDATE t SET x=1 */",
		"SELECT /*+ SET_VAR(max_execution_time=10000) */ 1",
		"SELECT 1--x INTO OUTFILE 'x'",
		"SELECT 1 /* a /* b */ c */",
		"SELECT GET_LOCK('x',30)",
		"SELECT BENCHMARK(10,1)",
		"SELECT LOAD_FILE('/etc/passwd')",
		"SELECT LAST_INSERT_ID(1)",
		"SELECT user_db.write_it()",
		"SELECT (SELECT evil())",
		"SELECT * FROM (SELECT f()) q",
		"SELECT * FROM f()",
		"SHOW TABLES",
		"EXPLAIN SELECT 1",
		"EXPLAIN FORMAT=JSON SELECT 1",
		"EXPLAIN ANALYZE SELECT SLEEP(20)",
		"ANALYZE TABLE source_marker",
		"SELECT 1; EXPLAIN ANALYZE SELECT 2",
		"WITH c AS (SELECT 1) UPDATE t SET x=1",
	] {
		assert!(validate(sql).is_err(), "{sql}");
	}
}

fn fixture_file(name: &str) -> Vec<u8> {
	let dir = std::path::PathBuf::from(std::env::var_os("NYALA_TEST_MYSQL_FIXTURE").unwrap());
	std::fs::read(dir.join(name)).unwrap()
}

pub(crate) fn fixture(suffix: &str) -> Value {
	let mut input = params();
	input["port"] = json!(String::from_utf8(fixture_file("port"))
		.unwrap()
		.trim()
		.parse::<u16>()
		.unwrap());
	input["database"] = json!(format!("nyala_{suffix}"));
	input["user"] = json!(format!("nyala_reader_{suffix}"));
	input["password"] = json!(
		String::from_utf8(fixture_file(&format!("{suffix}.password")))
			.unwrap()
			.trim_end()
	);
	input
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_bindings_use_prepared_values() {
	let db = connect(fixture("a").as_object().unwrap(), true).unwrap();
	let raw = "x'; DROP TABLE source_marker; --";
	let values = [
		Binding::Text(raw.into()),
		Binding::Integer(i64::MAX),
		Binding::Null,
	];
	let sql = "SELECT ? AS label, CAST(? AS SIGNED) AS n, ? AS optional";
	validate(sql).unwrap();
	let stop = AtomicU8::new(0);
	for manual in [false, true] {
		if manual {
			db.begin_transaction(false).unwrap();
		}
		let result = db.execute_bound(sql, Duration::from_secs(5), &stop, manual, &values);
		assert_eq!(result.state, State::Completed, "{:?}", result.error);
		let row = &result.results[0].rows[0];
		assert_eq!(row[0]["value"], raw);
		assert_eq!(row[1]["text"], "9223372036854775807");
		assert_eq!(row[2]["type"], "null");
		if manual {
			db.rollback_transaction().unwrap();
		}
	}
	assert_eq!(
		db.execute_bound(sql, Duration::from_secs(5), &stop, false, &values[..1])
			.state,
		State::Failed
	);
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_authentication_and_transaction_boundary() {
	let mut input = fixture("a");
	input["password"] = json!("deliberately-wrong");
	let error = connect(input.as_object().unwrap(), false).unwrap_err();
	assert_eq!(error.kind, ErrorKind::AuthFailed);
	assert!(!error.to_json().to_string().contains("deliberately-wrong"));
	let mut input = fixture("a");
	input["sslMode"] = json!("verify-full");
	assert_eq!(
		connect(input.as_object().unwrap(), false).unwrap_err().kind,
		ErrorKind::TlsError
	);
	// Only this connector knows the temporary CA.
	let tls = options(input.as_object().unwrap(), false)
		.unwrap()
		.ssl_ca_from_pem(fixture_file("ca.pem"));
	assert_eq!(connect_with(tls).unwrap().test_result()["ok"], true);
	let mut input = fixture("a");
	input["user"] = json!("nyala_writer_a");
	input["password"] = json!(String::from_utf8(fixture_file("writer.password"))
		.unwrap()
		.trim_end());
	let writer = connect(input.as_object().unwrap(), true).unwrap();
	let mut holder = writer.pair.borrow_mut();
	let data = &mut holder.as_mut().unwrap().data;
	writer.runtime.block_on(async {
		data.execute("START TRANSACTION READ ONLY").await.unwrap();
		// Independently check the server guard with a fixture account that has
		// UPDATE privilege. The condition never matches any row.
		let err = query("UPDATE source_marker SET label=label WHERE FALSE")
			.execute(&mut *data)
			.await
			.unwrap_err();
		assert_eq!(mysql_error(err).kind, ErrorKind::ReadOnlyDenied);
		data.execute("ROLLBACK").await.unwrap();
	});
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_manual_snapshot_and_rollback_after_failure() {
	let db = connect(fixture("a").as_object().unwrap(), true).unwrap();
	let stop = AtomicU8::new(0);
	let identity = "SELECT CONNECTION_ID(), label FROM source_marker";
	let execute = |sql| db.execute_in_transaction(sql, Duration::from_secs(4), &stop);
	db.begin_transaction(false).unwrap();
	assert_eq!(
		db.begin_transaction(false).unwrap_err().kind,
		ErrorKind::InvalidSession
	);
	let before = execute(identity);
	assert_eq!(before.state, State::Completed, "{before:?}");
	assert_eq!(
		db.execute(identity, Duration::from_secs(2), &stop).state,
		State::Failed
	);
	// A savepoint would disappear on any intervening automatic transaction.
	{
		let mut holder = db.pair.borrow_mut();
		let data = &mut holder.as_mut().unwrap().data;
		db.runtime
			.block_on(data.execute("SAVEPOINT test_snapshot"))
			.unwrap();
	}
	let many = execute("SELECT n FROM export_rows ORDER BY n");
	assert_eq!(many.state, State::Completed, "{many:?}");
	assert_eq!(many.results[0].rows.len(), 4501);
	assert_eq!(before.results[0].rows, execute(identity).results[0].rows);
	{
		let mut holder = db.pair.borrow_mut();
		let data = &mut holder.as_mut().unwrap().data;
		db.runtime
			.block_on(data.execute("RELEASE SAVEPOINT test_snapshot"))
			.unwrap();
	}
	db.commit_transaction().unwrap();
	assert!(db.commit_transaction().is_err());
	for (sql, kind) in [
		(
			"SELECT * FROM restricted_marker",
			ErrorKind::PermissionDenied,
		),
		(
			"UPDATE source_marker SET label = label",
			ErrorKind::ReadOnlyDenied,
		),
	] {
		db.begin_transaction(false).unwrap();
		let outcome = execute(sql);
		assert_eq!(outcome.state, State::Failed, "{outcome:?}");
		assert_eq!(outcome.error.unwrap().kind, kind);
		assert!(outcome.rollback.is_none());
		assert!(db.commit_transaction().is_err());
		assert_eq!(execute("SELECT 1").state, State::Failed);
		db.rollback_transaction().unwrap();
	}
	for cancel in [false, true] {
		db.begin_transaction(false).unwrap();
		let outcome = std::thread::scope(|scope| {
			let duration = if cancel {
				scope.spawn(|| {
					std::thread::sleep(Duration::from_millis(180));
					stop.store(Stop::Cancelled as u8, Ordering::SeqCst);
				});
				Duration::from_secs(4)
			} else {
				Duration::from_millis(180)
			};
			db.execute_in_transaction("SELECT SLEEP(20)", duration, &stop)
		});
		assert_eq!(outcome.state, State::Cancelled, "{outcome:?}");
		assert!(outcome.rollback.is_none());
		assert!(db.commit_transaction().is_err());
		stop.store(0, Ordering::SeqCst);
		db.rollback_transaction().unwrap();
	}
	let after = db.execute(identity, Duration::from_secs(2), &stop);
	assert_eq!(after.results[0].rows, before.results[0].rows);
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_manual_loss_discards_both_sockets() {
	for operation in ["query", "commit", "rollback"] {
		let db = connect(fixture("b").as_object().unwrap(), true).unwrap();
		db.begin_transaction(false).unwrap();
		let execute =
			|| db.execute_in_transaction("SELECT 1", Duration::from_secs(2), &AtomicU8::new(0));
		assert_eq!(execute().state, State::Completed);
		{
			let mut holder = db.pair.borrow_mut();
			let pair = holder.as_mut().unwrap();
			// Only kill this fixture reader's own active data connection.
			let kill = format!("KILL CONNECTION {}", pair.id);
			db.runtime
				.block_on(pair.control.execute(AssertSqlSafe(kill)))
				.unwrap();
		}
		if operation == "query" {
			assert_eq!(execute().state, State::Unknown);
		} else {
			let result = if operation == "commit" {
				db.commit_transaction()
			} else {
				db.rollback_transaction()
			};
			assert_eq!(result.unwrap_err().kind, ErrorKind::UnknownCommitStatus);
		}
		assert!(db.pair.borrow().is_none());
		assert_eq!(
			db.begin_transaction(false).unwrap_err().kind,
			ErrorKind::NetworkUnreachable
		);
		assert_eq!(execute().state, State::Unknown);
	}
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_metadata_values_and_permissions() {
	let db = connect(fixture("a").as_object().unwrap(), true).unwrap();
	let list = |params: Value| {
		db.metadata(MetadataCall::ListObjects, params.as_object().unwrap())
			.unwrap()
	};
	let schemas = list(json!({"kinds":["schema"],"limit":10}));
	assert_eq!(
		schemas["objects"],
		json!([
			{ "kind": "schema", "name": "nyala_a" },
			{ "kind": "schema", "name": "nyala_ddl" }
		])
	);
	let mut request = json!({"schema":"nyala_a","kinds":["table"],"limit":1});
	let names = [
		"completion_probe",
		"events",
		"export_rows",
		"source_marker",
		"write_denied",
		"write_probe",
	];
	for (i, name) in names.into_iter().enumerate() {
		let page = list(request.clone());
		assert_eq!(page["objects"][0]["name"], name);
		assert_eq!(page["hasMore"], i + 1 < names.len());
		if i + 1 < names.len() {
			request["cursor"] = page["nextCursor"].clone();
		}
	}
	request["kinds"] = json!(["view"]);
	assert!(db
		.metadata(MetadataCall::ListObjects, request.as_object().unwrap())
		.is_err());
	let views = list(json!({"kinds":["view"],"limit":10}));
	assert_eq!(views["objects"][0]["name"], "marker_view");
	let indexes = list(json!({"kinds":["index"],"limit":10}));
	assert!(indexes["objects"]
		.as_array()
		.unwrap()
		.iter()
		.any(|o| o["name"] == "source_marker.source_marker_label_idx"));
	let description = db
		.metadata(
			MetadataCall::Describe,
			json!({"object":{"name":"events"}}).as_object().unwrap(),
		)
		.unwrap();
	assert_eq!(description["columns"][0]["name"], "id");
	assert_eq!(description["columns"][0]["primaryKey"], true);
	assert_eq!(
		db.metadata(
			MetadataCall::Describe,
			json!({"object":{"name":"restricted_marker"}})
				.as_object()
				.unwrap()
		)
		.unwrap_err()
		.kind,
		ErrorKind::PermissionDenied
	);
	let stop = AtomicU8::new(0);
	let execute = |sql: &str| {
		validate(sql).unwrap();
		db.execute(sql, Duration::from_secs(5), &stop)
	};
	let values = execute("SELECT * FROM `nyala_a`.`events`;");
	assert_eq!(values.state, State::Completed, "{values:?}");
	assert_eq!(
		values.results[0].rows[0],
		vec![
			json!({"type":"int64","text":"9223372036854775807"}),
			json!({"type":"decimal","text":"123456789012345678901.1234567890"}),
			json!({"type":"date","iso":"2024-02-29"}),
			json!({"type":"string","value":"2024-02-29 09:30:00"}),
			json!({"type":"null"}),
			json!({"type":"bool","value":true}),
			json!({"type":"bytes","encoding":"base64","data":"AP8="}),
		]
	);
	let empty = execute("SELECT label FROM source_marker WHERE FALSE");
	assert_eq!(empty.results[0].columns[0]["name"], "label");
	assert!(empty.results[0].rows.is_empty());
	let more = execute(
		"WITH RECURSIVE c AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM c WHERE n < 105) SELECT n FROM c"
	);
	assert_eq!(more.results[0].rows.len(), 105);
	let large = execute(
		"WITH RECURSIVE c AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM c WHERE n < 101)
		SELECT a.n FROM c a CROSS JOIN c b",
	);
	assert_eq!(large.error.unwrap().kind, ErrorKind::ResourceLimit);
	let unsigned = execute("SELECT CAST(18446744073709551615 AS UNSIGNED)");
	assert_eq!(
		unsigned.results[0].rows[0][0],
		json!({"type":"decimal","text":"18446744073709551615"})
	);
	assert_eq!(
		execute("SELECT * FROM restricted_marker")
			.error
			.unwrap()
			.kind,
		ErrorKind::PermissionDenied
	);
	assert_eq!(
		execute("SELECT label FROM marker_view").results[0].rows[0][0]["value"],
		"A"
	);
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_interrupts_only_its_own_query_and_reuses_the_connection() {
	let db = connect(fixture("b").as_object().unwrap(), true).unwrap();
	// A server can default to RELEASE on both connections. Neither the
	// implicit query rollback nor the cancel path should close its socket.
	{
		let mut holder = db.pair.borrow_mut();
		let pair = holder.as_mut().unwrap();
		for conn in [&mut pair.data, &mut pair.control] {
			db.runtime
				.block_on(conn.execute("SET SESSION completion_type=2"))
				.unwrap();
		}
	}
	let stop = AtomicU8::new(0);
	let execute = |sql: &str, ms: u64| db.execute(sql, Duration::from_millis(ms), &stop);
	let before = execute("SELECT CONNECTION_ID()", 2000);
	let timed = execute("SELECT SLEEP(20)", 180);
	assert_eq!(timed.state, State::Cancelled, "{timed:?}");
	assert_eq!(timed.error.unwrap().kind, ErrorKind::QueryTimeout);
	std::thread::scope(|scope| {
		scope.spawn(|| {
			std::thread::sleep(Duration::from_millis(180));
			stop.store(Stop::Cancelled as u8, Ordering::SeqCst);
		});
		let cancelled = execute("SELECT 1 FROM source_marker WHERE SLEEP(20)=0", 5000);
		assert_eq!(cancelled.state, State::Cancelled, "{cancelled:?}");
		assert_eq!(cancelled.error.unwrap().kind, ErrorKind::QueryCancelled);
	});
	stop.store(0, Ordering::SeqCst);
	let after = execute("SELECT CONNECTION_ID(), label FROM source_marker", 2000);
	assert_eq!(before.results[0].rows[0][0], after.results[0].rows[0][0]);
	assert_eq!(after.results[0].rows[0][1]["value"], "B");
	// A stale or re-routed control connection may not target an unverified peer.
	db.pair.borrow_mut().as_mut().unwrap().uuid.clear();
	assert_eq!(execute("SELECT SLEEP(1)", 180).state, State::Unknown);
	assert!(db.pair.borrow().is_none());
	assert_eq!(
		execute("SELECT 1", 2000).error.unwrap().kind,
		ErrorKind::NetworkUnreachable
	);
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_estimates_pin_the_plan_version_and_limit_payloads_without_losing_the_session() {
	let db = connect(fixture("a").as_object().unwrap(), true).unwrap();
	{
		let mut holder = db.pair.borrow_mut();
		let data = &mut holder.as_mut().unwrap().data;
		db.runtime
			.block_on(data.execute("SET SESSION explain_json_format_version=2"))
			.unwrap();
	}

	let stop = AtomicU8::new(Stop::Cancelled as u8);
	let explain = |sql: &str| {
		validate(sql).unwrap();
		db.explain(sql, Duration::from_secs(5), &stop)
	};
	let cancelled = explain("SELECT 1");
	assert_eq!(cancelled.state, State::Cancelled);
	assert_eq!(cancelled.error.unwrap().kind, ErrorKind::QueryCancelled);
	stop.store(0, Ordering::SeqCst);
	let plan = explain("SELECT label FROM source_marker");
	assert_eq!(plan.state, State::Completed, "{plan:?}");
	let text = plan.results[0].rows[0][0]["value"].as_str().unwrap();
	let value: Value = serde_json::from_str(text).unwrap();
	assert_eq!(value["query_block"]["table"]["table_name"], "source_marker");

	// JSON-escaping this literal expands attached_condition beyond the plan
	// limit while the original SQL stays below the 256 KiB parser limit.
	let large = explain(&format!(
		"SELECT label FROM source_marker WHERE label LIKE '%{}'",
		"\x01".repeat(190 * 1024),
	));
	assert!(large.results.is_empty());
	assert_eq!(large.error.unwrap().kind, ErrorKind::ResourceLimit);
	assert_eq!(explain("SELECT 1").state, State::Completed);
}

fn rpc_session(features: &[&str]) -> (Value, impl FnMut(&str, Value) -> Value) {
	rpc_session_version(3, features)
}

fn rpc_session_version(minor: u32, features: &[&str]) -> (Value, impl FnMut(&str, Value) -> Value) {
	let mut server = crate::server::Server::new();
	let mut rpc = move |method: &str, params: Value| {
		let request = json!({"jsonrpc":"2.0","method":method,"id":"rq_mysql","params":params});
		let reply = server.round_trip(&serde_json::to_vec(&request).unwrap());
		server.settle();
		reply
			.messages
			.into_iter()
			.find(|v| v["id"] == "rq_mysql")
			.unwrap()
	};
	let hello = rpc(
		"runtime.hello",
		json!({
			"protocolMajor":1, "protocolMinor":minor,"clientBuild":"test",
			"supportedFeatures":features
		}),
	);
	assert_eq!(
		hello["result"]["protocolMinor"],
		crate::protocol::PROTOCOL_MINOR
	);
	let opened = rpc("connection.open", fixture("a"));
	let session = &opened["result"];
	assert_eq!(session["capabilities"]["driver"], "mysql");
	assert_eq!(session["capabilities"]["readOnly"], true);
	assert_eq!(
		session["capabilities"]["supportsTransactions"],
		features.contains(&"transaction")
	);
	let key =
		json!({"sessionId":session["sessionId"],"sessionGeneration":session["sessionGeneration"]});
	(key, rpc)
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_manual_rpc_lost_commit_never_reopens_the_session() {
	let (key, mut rpc) = rpc_session_version(
		5,
		&["mysql", "transaction", "query.execute", "result.fetchPage"],
	);
	let mut owner = key.clone();
	owner["ownerId"] = json!("tab_mysql");
	let begin = rpc("transaction.begin", owner.clone());
	assert_eq!(begin["result"]["state"], "active");
	owner["transactionId"] = begin["result"]["transactionId"].clone();
	let mut request = owner.clone();
	request["mode"] = json!("statement");
	request["timeoutMs"] = json!(3000);
	request["maxInitialRows"] = json!(1);
	request["sql"] = json!("SELECT CONNECTION_ID()");
	let job = rpc("query.execute", request.clone());
	let state = rpc(
		"query.getState",
		json!({"executionId":job["result"]["executionId"]}),
	);
	assert_eq!(state["result"]["state"], "completed");
	let page = rpc(
		"result.fetchPage",
		json!({"resultId":state["result"]["resultIds"][0],"cursor":null,"limit":1}),
	);
	let id = page["result"]["rows"][0][0]["text"]
		.as_str()
		.unwrap()
		.parse::<u64>()
		.unwrap();
	let peer = connect(fixture("a").as_object().unwrap(), true).unwrap();
	let mut holder = peer.pair.borrow_mut();
	let kill = format!("KILL CONNECTION {id}");
	peer.runtime
		.block_on(holder.as_mut().unwrap().data.execute(AssertSqlSafe(kill)))
		.unwrap();
	assert_eq!(
		rpc("transaction.commit", owner.clone())["error"]["data"]["kind"],
		"UNKNOWN_COMMIT_STATUS"
	);
	assert_eq!(
		rpc("transaction.commit", owner)["error"]["data"]["kind"],
		"INVALID_SESSION"
	);
	assert_eq!(
		rpc("query.execute", request)["error"]["data"]["kind"],
		"INVALID_SESSION"
	);
	assert_eq!(rpc("connection.close", key)["result"]["closed"], true);
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_rpc_keeps_session_and_feature_boundaries() {
	let (key, mut rpc) = rpc_session(&[
		"mysql",
		"query.execute",
		"result.fetchPage",
		"query.explain",
		"result.export",
	]);
	let mut request = key.clone();
	request["sql"] = json!("SELECT label FROM source_marker");
	request["timeoutMs"] = json!(3000);
	request["maxInitialRows"] = json!(10);
	for (mode, kind) in [
		("script", "INVALID_PARAMS"),
		("explain", "PROTOCOL_MISMATCH"),
	] {
		request["mode"] = json!(mode);
		assert_eq!(
			rpc("query.execute", request.clone())["error"]["data"]["kind"],
			kind
		);
	}
	request["mode"] = json!("statement");
	let job = rpc("query.execute", request);
	let state = rpc(
		"query.getState",
		json!({"executionId":job["result"]["executionId"]}),
	);
	let result = &state["result"]["resultIds"][0];
	let page = rpc(
		"result.fetchPage",
		json!({"resultId":result,"limit":1,"cursor":null}),
	);
	assert_eq!(page["result"]["rows"][0][0]["value"], "A");
	let mut export = key.clone();
	export["resultId"] = result.clone();
	export["executionId"] = job["result"]["executionId"].clone();
	export["format"] = json!("csv");
	export["cursor"] = Value::Null;
	assert_eq!(
		rpc("result.export", export)["error"]["data"]["kind"],
		"PROTOCOL_MISMATCH"
	);
	assert!(rpc("connection.close", key).get("result").is_some());
	assert_eq!(
		rpc("connection.listSessions", json!({}))["result"]["sessions"][0]["state"],
		"closed"
	);
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_tools_do_not_replace_each_methods_own_feature() {
	let (key, mut rpc) =
		rpc_session(&["mysql", "mysql.tools", "query.execute", "result.fetchPage"]);
	let mut request = key.clone();
	request["mode"] = json!("explain");
	request["sql"] = json!("SELECT 1");
	request["timeoutMs"] = json!(3000);
	request["maxInitialRows"] = json!(1);
	assert_eq!(
		rpc("query.execute", request)["error"]["data"]["kind"],
		"PROTOCOL_MISMATCH"
	);
	assert_eq!(
		rpc("result.export", key)["error"]["data"]["kind"],
		"PROTOCOL_MISMATCH"
	);
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_estimates_never_execute_or_export_and_data_exports_reuse_the_grid_handle() {
	let (key, mut rpc) = rpc_session(&[
		"mysql",
		"mysql.tools",
		"query.execute",
		"query.explain",
		"result.export",
		"result.fetchPage",
		"result.release",
	]);
	let mut query = key.clone();
	query["mode"] = json!("explain");
	query["timeoutMs"] = json!(3000);
	query["maxInitialRows"] = json!(1);
	for sql in [
		"EXPLAIN ANALYZE SELECT SLEEP(20)",
		"UPDATE source_marker SET label='x'",
		"SELECT 1; SELECT 2",
		"SELECT /*!50000 SLEEP(20) */ 1",
	] {
		query["sql"] = json!(sql);
		let denied = rpc("query.execute", query.clone());
		assert_eq!(denied["error"]["data"]["kind"], "READ_ONLY_DENIED", "{sql}");
	}

	let mut export = key.clone();
	export["format"] = json!("json");
	export["cursor"] = Value::Null;
	let statement = "SELECT r.n AS row_no, NOW(6) AS stamp, e.id, r.note, e.optional AS missing
		FROM export_rows r CROSS JOIN events e ORDER BY r.n;";
	for (mode, sql) in [
		("explain", "SELECT SLEEP(20) FROM source_marker"),
		("statement", statement),
	] {
		query["mode"] = json!(mode);
		query["sql"] = json!(sql);
		let job = rpc("query.execute", query.clone());
		export["executionId"] = job["result"]["executionId"].clone();
		let state = rpc(
			"query.getState",
			json!({"executionId":export["executionId"]}),
		);
		assert_eq!(state["result"]["state"], "completed", "{state}");
		export["resultId"] = state["result"]["resultIds"][0].clone();
		let fetch =
			|cursor: Value| json!({"resultId":export["resultId"],"cursor":cursor,"limit":1});
		let first = rpc("result.fetchPage", fetch(Value::Null));
		let page = &first["result"];
		if mode == "explain" {
			assert_eq!(page["hasMore"], false);
			assert_eq!(page["columns"].as_array().unwrap().len(), 1);
			assert_eq!(page["rows"][0][0]["type"], "string");
			let plan: Value =
				serde_json::from_str(page["rows"][0][0]["value"].as_str().unwrap()).unwrap();
			assert_eq!(plan["query_block"]["table"]["table_name"], "source_marker");
			assert_eq!(
				rpc("result.export", export.clone())["error"]["data"]["kind"],
				"INVALID_PARAMS"
			);
			continue;
		}
		let stamp = page["rows"][0][1]["value"].as_str().unwrap();
		for format in ["json", "csv"] {
			let mut params = export.clone();
			params["format"] = json!(format);
			let mut text = String::new();
			loop {
				let response = rpc("result.export", params.clone());
				let chunk = &response["result"];
				assert_eq!(chunk["rowCount"], 4501);
				let part = chunk["text"].as_str().unwrap();
				assert!((1..=256 * 1024).contains(&part.len()));
				text.push_str(part);
				assert!(text.len() < 2 * 1024 * 1024);
				if chunk["hasMore"] == false {
					break;
				}
				params["cursor"] = chunk["nextCursor"].clone();
			}
			assert!(text.len() > 256 * 1024);
			if format == "json" {
				let data: Value = serde_json::from_str(&text).unwrap();
				assert_eq!(data["columns"], page["columns"]);
				let rows = data["rows"].as_array().unwrap();
				assert_eq!(rows.len(), 4501);
				assert!(rows.iter().all(|row| row[1]["value"] == stamp));
				assert_eq!(rows[4500][2]["text"], "9223372036854775807");
				assert_eq!(rows[4500][4]["type"], "null");
			} else {
				assert!(text.starts_with("\"row_no\",\"stamp\",\"id\",\"note\",\"missing\"\r\n"));
				assert!(text.ends_with(&format!(
					"4501,\"{stamp}\",9223372036854775807,\"'=x,\"\"雪\"\"\ny\",\r\n"
				)));
			}
		}
		let next = rpc("result.fetchPage", fetch(page["nextCursor"].clone()));
		assert_eq!(next["result"]["rows"][0][0]["text"], "2");
		rpc("result.release", json!({"resultId":export["resultId"]}));
		assert_eq!(
			rpc("result.export", export.clone())["error"]["data"]["kind"],
			"RESULT_EXPIRED"
		);
	}
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_catalog_details_and_filters() {
	let db = connect(fixture("a").as_object().unwrap(), true).unwrap();
	crate::metadata::verify_remote_catalog("nyala_a", |call, params| db.metadata(call, params));
}

#[test]
#[ignore = "requires NYALA_TEST_MYSQL_FIXTURE"]
fn live_mysql_write_loss_invalidates_commit_without_replay() {
	let db = connect(fixture("a").as_object().unwrap(), true).unwrap();
	db.begin_transaction(true).unwrap();
	let mut batch = write::parse(Some(
		&json!([{"sql":"INSERT INTO write_probe(id,name) VALUES(8674,'abandon')"}]),
	))
	.unwrap();
	assert_eq!(db.write(write::Operation::Apply(&mut batch)).unwrap(), 1);
	{
		let mut holder = db.pair.borrow_mut();
		let pair = holder.as_mut().unwrap();
		let kill = format!("KILL CONNECTION {}", pair.id);
		db.runtime
			.block_on(pair.control.execute(AssertSqlSafe(kill)))
			.unwrap();
	}
	assert_eq!(
		db.commit_transaction().unwrap_err().kind,
		ErrorKind::UnknownCommitStatus
	);
	assert_eq!(
		db.begin_transaction(true).unwrap_err().kind,
		ErrorKind::NetworkUnreachable
	);
	let peer = connect(fixture("a").as_object().unwrap(), true).unwrap();
	let mut holder = peer.pair.borrow_mut();
	let row = peer
		.runtime
		.block_on(
			query("SELECT 1 FROM write_probe WHERE id=8674")
				.fetch_optional(&mut holder.as_mut().unwrap().data),
		)
		.unwrap();
	assert!(row.is_none());
}
