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
		"WITH c AS (SELECT 1) UPDATE t SET x=1",
	] {
		assert!(validate(sql).is_err(), "{sql}");
	}
}

fn fixture_file(name: &str) -> Vec<u8> {
	let dir = std::path::PathBuf::from(std::env::var_os("NYALA_TEST_MYSQL_FIXTURE").unwrap());
	std::fs::read(dir.join(name)).unwrap()
}

fn fixture(suffix: &str) -> Value {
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
fn live_mysql_metadata_values_and_permissions() {
	let db = connect(fixture("a").as_object().unwrap(), true).unwrap();
	let list = |params: Value| {
		db.metadata(MetadataCall::ListObjects, params.as_object().unwrap())
			.unwrap()
	};
	let schemas = list(json!({"kinds":["schema"],"limit":10}));
	assert_eq!(
		schemas["objects"],
		json!([{"kind":"schema","name":"nyala_a"}])
	);
	let mut request = json!({"schema":"nyala_a","kinds":["table"],"limit":1});
	let page = list(request.clone());
	assert_eq!(page["objects"][0]["name"], "events");
	assert_eq!(page["hasMore"], true);
	request["cursor"] = page["nextCursor"].clone();
	let page = list(request.clone());
	assert_eq!(page["objects"][0]["name"], "source_marker");
	assert_eq!(page["hasMore"], false);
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
fn live_mysql_rpc_keeps_session_and_feature_boundaries() {
	let mut server = crate::server::Server::new();
	let mut rpc = |method: &str, params: Value| {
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
			"protocolMajor":1, "protocolMinor":3,"clientBuild":"test",
			"supportedFeatures":["mysql","query.execute","result.fetchPage","query.explain","result.export"]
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
	let key =
		json!({"sessionId":session["sessionId"],"sessionGeneration":session["sessionGeneration"]});
	let mut request = key.clone();
	request["sql"] = json!("SELECT label FROM source_marker");
	request["timeoutMs"] = json!(3000);
	request["maxInitialRows"] = json!(10);
	for mode in ["script", "explain"] {
		request["mode"] = json!(mode);
		assert_eq!(
			rpc("query.execute", request.clone())["error"]["data"]["kind"],
			"INVALID_PARAMS"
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
		"INVALID_PARAMS"
	);
	assert!(rpc("connection.close", key).get("result").is_some());
	assert_eq!(
		rpc("connection.listSessions", json!({}))["result"]["sessions"][0]["state"],
		"closed"
	);
}
