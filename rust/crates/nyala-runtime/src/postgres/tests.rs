/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

use super::*;
use crate::remote::List;
use std::net::IpAddr;

fn target() -> Value {
	json!({"driver":"postgresql","host":"127.0.0.1","port":5432,"user":"reader",
		"database":"test","sslMode":"disable","readOnly":true})
}

#[test]
fn only_loopback_may_use_plaintext_and_no_ambient_defaults_are_accepted() {
	let mut params = target();
	for host in ["127.0.0.1", "::1"] {
		params["host"] = json!(host);
		assert!(Target::parse(params.as_object().unwrap(), true, DRIVER).is_ok());
	}
	for host in [
		"localhost",
		"/tmp",
		"example.org",
		"0.0.0.0",
		"127.0.0.1,example.org",
		"127.0.0.2",
		"0:0:0:0:0:0:0:1",
	] {
		params["host"] = json!(host);
		assert!(Target::parse(params.as_object().unwrap(), true, DRIVER).is_err());
	}
	params["sslMode"] = json!("verify-full");
	params["host"] = json!("db.example.org");
	assert!(Target::parse(params.as_object().unwrap(), false, DRIVER).is_ok());
	for key in [
		"driver", "host", "port", "database", "user", "readOnly", "sslMode",
	] {
		let mut missing = params.clone();
		missing.as_object_mut().unwrap().remove(key);
		assert!(Target::parse(missing.as_object().unwrap(), true, DRIVER).is_err());
	}
	for (key, value) in [
		("host", json!("/tmp")),
		("sslMode", json!("prefer")),
		("password", json!(false)),
		("port", json!(0)),
		("port", json!(65536)),
		("readOnly", json!(false)),
		("user", json!("")),
		("user", json!("control\t")),
		("database", json!("a\0b")),
		("path", json!("test.sqlite")),
	] {
		let mut invalid = params.clone();
		invalid[key] = value;
		assert!(
			Target::parse(invalid.as_object().unwrap(), true, DRIVER).is_err(),
			"{key}"
		);
	}
	params["profileId"] = json!("p_1");
	assert!(Target::parse(params.as_object().unwrap(), false, DRIVER).is_err());
	assert!(Target::parse(params.as_object().unwrap(), true, DRIVER).is_ok());
}

#[test]
fn only_one_read_query_passes_the_local_gate() {
	for text in [
		"SELECT 1;",
		"SELECT ';' AS literal",
		"SELECT $$a;b$$",
		"SELECT $tag$a;b$tag$",
		r"SELECT E'it\'s ; a string'",
		"/* outer /* nested */ still a comment */ SELECT 1;",
		"/* a */ SELECT pg_sleep(10)",
		"SELECT count(*) FROM public.source_marker",
		"SELECT * FROM generate_series(1,500)",
		"SELECT 1 FROM pg_sleep(20);",
		"WITH t AS (SELECT 1) SELECT * FROM t",
	] {
		assert!(validate(text).is_ok(), "{text}");
	}
	for text in [
		"COMMIT",
		"EXPLAIN ANALYZE SELECT 1",
		"EXPLAIN (ANALYZE TRUE, FORMAT JSON) SELECT pg_sleep(20)",
		"SET transaction_read_only=off",
		"RESET ALL",
		"SELECT 1; SELECT 2",
		"COPY t TO STDOUT",
		"SELECT * INTO other FROM public.t",
		"SELECT * FROM t FOR UPDATE",
		"WITH u AS (DELETE FROM t RETURNING *) SELECT * FROM u",
		"SELECT nextval('s')",
		"SELECT pg_catalog.set_config('transaction_read_only','off',true)",
		"SELECT * FROM pg_catalog.set_config('transaction_read_only','off',true)",
		"SELECT my_schema.side_effects()",
		"SELECT pg_advisory_lock(1)",
		"SELECT (SELECT set_config('search_path','unsafe',false))",
		"SELECT * FROM (SELECT public.unsafe()) AS t",
		"SELECT 1\0",
		"TABLE public.t; SET ROLE postgres",
		"DO $$ BEGIN NULL; END $$",
	] {
		assert!(validate(text).is_err(), "{text}");
	}
}

#[test]
fn parser_rejects_pathological_input_before_building_a_deep_tree() {
	let expression = format!("SELECT {}0", "1+".repeat(4096));
	let literal = format!("SELECT '{}'", "x".repeat(256 * 1024));
	for sql in [expression, literal] {
		assert_eq!(validate(&sql).unwrap_err().kind, ErrorKind::ResourceLimit);
	}
}

#[test]
fn numeric_binary_preserves_sign_scale_and_leading_groups() {
	for (value, expected) in [
		(vec![0, 0, 0, 2], "0.00"),
		(vec![2, 1, 0x4000, 4, 1234, 42], "-12340042.0000"),
		(vec![1, 0xfffe, 0, 8, 1], "0.00000001"),
		(vec![2, 0, 0, 2, 1, 2300], "1.23"),
		(vec![1, 2, 0, 0, 1], "100000000"),
	] {
		let bytes: Vec<u8> = value.into_iter().flat_map(u16::to_be_bytes).collect();
		assert_eq!(values::numeric(&bytes).unwrap(), expected);
	}
	assert!(values::numeric(&[]).is_err());
	assert!(values::numeric(&[0, 0, 0, 0, 0xc0, 0, 0, 0]).is_err());
}

#[test]
fn metadata_cursors_are_scoped_to_schema_kind_and_session() {
	let mut params = json!({"sessionId":"s_1", "sessionGeneration":1, "kinds":["table"], "schema":"public", "limit":1});
	let list = List::parse(params.as_object().unwrap(), "public", DRIVER).unwrap();
	params["cursor"] = json!(list.cursor("table", "n:1"));
	assert!(List::parse(params.as_object().unwrap(), "public", DRIVER).is_ok());
	for (key, value) in [
		("kinds", json!(["view"])),
		("schema", json!("other")),
		("sessionId", json!("s_2")),
		("limit", json!(1001)),
		("kinds", json!(["schema", "table"])),
	] {
		let mut invalid = params.clone();
		invalid[key] = value;
		assert!(List::parse(invalid.as_object().unwrap(), "public", DRIVER).is_err());
	}
}

// scripts/nyala/pg-fixture.sh start <absolute-dir>, then set NYALA_TEST_PG_FIXTURE
// to that directory and run cargo test --locked --lib live_postgres -- --ignored.
fn fixture_file(name: &str) -> String {
	let dir = std::path::PathBuf::from(std::env::var_os("NYALA_TEST_PG_FIXTURE").unwrap());
	std::fs::read_to_string(dir.join(name)).unwrap()
}

fn fixture_params() -> Value {
	let mut params = target();
	params["port"] = json!(fixture_file("port").trim().parse::<u16>().unwrap());
	params["database"] = json!("nyala_a");
	params["user"] = json!("nyala_reader_a");
	params["password"] = json!(fixture_file("a.password").trim_end());
	params
}

#[test]
#[ignore = "requires scripts/nyala/pg-fixture.sh and NYALA_TEST_PG_FIXTURE"]
fn live_postgres() {
	let mut params = fixture_params();
	params["password"] = json!("deliberately-incorrect");
	let error = connect(params.as_object().unwrap(), false).unwrap_err();
	assert_eq!(error.kind, ErrorKind::AuthFailed);
	assert!(!error
		.to_json()
		.to_string()
		.contains("deliberately-incorrect"));
	params = fixture_params();
	let db = connect(params.as_object().unwrap(), true).unwrap();
	params["sslMode"] = json!("verify-full");
	assert_eq!(
		connect(params.as_object().unwrap(), false)
			.unwrap_err()
			.kind,
		ErrorKind::TlsError
	);
	// Give this connector alone a temporary CA. Production uses OS roots only.
	let cert =
		native_tls::Certificate::from_pem(fixture_file("cluster/server.crt").as_bytes()).unwrap();
	let tls = native_tls::TlsConnector::builder()
		.add_root_certificate(cert)
		.build()
		.unwrap();
	let config = Target::parse(params.as_object().unwrap(), false, DRIVER)
		.unwrap()
		.config();
	let tls = MakeTlsConnector::new(tls);
	let secure = connect_with_tls(config, tls.clone()).unwrap();
	assert_eq!(secure.test_result()["ok"], true);
	// Pin the socket to the same fixture and vary only its expected TLS name.
	params["host"] = json!("wrong-name.invalid");
	let mut wrong_name = Target::parse(params.as_object().unwrap(), false, DRIVER)
		.unwrap()
		.config();
	wrong_name.hostaddr(IpAddr::V4(std::net::Ipv4Addr::LOCALHOST));
	assert_eq!(
		connect_with_tls(wrong_name, tls).unwrap_err().kind,
		ErrorKind::TlsError
	);
	assert_eq!(db.test_result()["ok"], true);
	let stop = AtomicU8::new(Stop::Running as u8);
	// A volatile call in the target would exceed the deadline if ANALYZE ran.
	let sql = "SELECT 1 AS n FROM pg_sleep(20)";
	validate(sql).unwrap();
	let plan = db.explain(sql, Duration::from_secs(2), &stop);
	assert_eq!(plan.state, State::Completed, "{plan:?}");
	assert_eq!(plan.results.len(), 1);
	assert_eq!(plan.results[0].columns.len(), 1);
	assert_eq!(plan.results[0].rows.len(), 1);
	let cell = &plan.results[0].rows[0][0];
	assert_eq!(cell["type"], "string");
	let parsed: Value = serde_json::from_str(cell["value"].as_str().unwrap()).unwrap();
	assert!(parsed[0]["Plan"]["Node Type"].is_string());
	assert!(parsed[0]["Plan"].get("Actual Rows").is_none());
	let wide = "SELECT * FROM public.source_marker WHERE label = repeat('x',1100000)";
	validate(wide).unwrap();
	assert_eq!(
		db.explain(wide, Duration::from_secs(5), &stop)
			.error
			.unwrap()
			.kind,
		ErrorKind::ResourceLimit
	);
	let execute = |sql: &str| {
		validate(sql).unwrap();
		db.execute(sql, Duration::from_secs(5), &stop)
	};
	let types =
		execute("SELECT events.*, current_setting('transaction_read_only') FROM analytics.events");
	assert_eq!(types.state, State::Completed, "{types:?}");
	assert_eq!(
		types.results[0].rows[0],
		vec![
			json!({"type":"int64","text":"9223372036854775807"}),
			json!({"type":"decimal","text":"123456789012345678901.1234567890"}),
			json!({"type":"date","iso":"2024-02-29"}),
			json!({"type":"timestampTz","iso":"2024-02-29T09:30:00Z"}),
			json!({"type":"null"}),
			json!({"type":"bool","value":true}),
			json!({"type":"bytes","encoding":"base64","data":"AP8="}),
			json!({"type":"string","value":"on"}),
		]
	);
	let schemas = db
		.metadata(
			MetadataCall::ListObjects,
			json!({"limit":1000, "kinds":["schema"]})
				.as_object()
				.unwrap(),
		)
		.unwrap();
	assert!(schemas["objects"]
		.as_array()
		.unwrap()
		.iter()
		.any(|obj| obj["name"] == "public"));
	assert!(!schemas["objects"]
		.as_array()
		.unwrap()
		.iter()
		.any(|obj| obj["name"] == "hidden"));
	let tables = db
		.metadata(
			MetadataCall::ListObjects,
			json!({"limit":1, "kinds":["table"],"schema":"pg_catalog"})
				.as_object()
				.unwrap(),
		)
		.unwrap();
	assert_eq!(tables["hasMore"], true);
	let next = json!({
		"limit":1, "kinds":["table"], "schema":"pg_catalog", "cursor":tables["nextCursor"]
	});
	let more = db
		.metadata(MetadataCall::ListObjects, next.as_object().unwrap())
		.unwrap();
	assert_ne!(tables["objects"], more["objects"]);
	let description = db
		.metadata(
			MetadataCall::Describe,
			json!({"object":{"schema":"pg_catalog","name":"pg_class"}})
				.as_object()
				.unwrap(),
		)
		.unwrap();
	assert_eq!(description["columns"][0]["name"], "oid");
	// Exercise the database boundary independently of local policy checks.
	// The snapshot must prevent even a direct call from switching off READ ONLY.
	let attempted_override = db.execute(
		"SELECT set_config('transaction_read_only','off',true)",
		Duration::from_secs(5),
		&stop,
	);
	assert_eq!(attempted_override.state, State::Failed);
	assert_eq!(
		execute("SELECT current_setting('transaction_read_only')").results[0].rows[0][0]["value"],
		"on"
	);
	let at_limit = execute("SELECT * FROM generate_series(1,10000)");
	assert_eq!(at_limit.results[0].rows.len(), MAX_RESULT_ROWS);
	for (sql, kind) in [
		(
			"SELECT * FROM generate_series(1,10001)",
			ErrorKind::ResourceLimit,
		),
		("SELECT 1 / 0", ErrorKind::SqlSyntax),
		(
			"SELECT repeat('a',1048576) FROM generate_series(1,17)",
			ErrorKind::ResourceLimit,
		),
		(
			"SELECT decode(repeat('ff',1048577),'hex')",
			ErrorKind::ResourceLimit,
		),
		(
			"SELECT * FROM public.restricted_marker",
			ErrorKind::PermissionDenied,
		),
		("SELECT * FROM hidden.redacted", ErrorKind::PermissionDenied),
	] {
		assert_eq!(execute(sql).error.unwrap().kind, kind);
	}
	let timed_out = db.execute("SELECT pg_sleep(10)", Duration::from_millis(150), &stop);
	assert_eq!(timed_out.error.unwrap().kind, ErrorKind::QueryTimeout);
	assert_eq!(execute("SELECT 1").state, State::Completed);
	std::thread::scope(|scope| {
		scope.spawn(|| {
			std::thread::sleep(Duration::from_millis(150));
			stop.store(Stop::Cancelled as u8, Ordering::SeqCst);
		});
		let cancelled = execute("SELECT pg_sleep(10)");
		assert_eq!(cancelled.error.unwrap().kind, ErrorKind::QueryCancelled);
		assert!(cancelled.elapsed_ms < 3000);
	});
	stop.store(Stop::Running as u8, Ordering::SeqCst);
	assert_eq!(execute("SELECT 1").state, State::Completed);
}

#[test]
#[ignore = "requires scripts/nyala/pg-fixture.sh and NYALA_TEST_PG_FIXTURE"]
fn live_postgres_tools_use_the_original_session_and_its_completed_handle() {
	let mut server = crate::server::Server::new();
	let mut rpc = |method: &str, params: Value| {
		let request = json!({"jsonrpc":"2.0","id":"rq_tools","method":method,"params":params});
		let reply = server.round_trip(&serde_json::to_vec(&request).unwrap());
		server.settle();
		reply
			.messages
			.into_iter()
			.find(|m| m["id"] == "rq_tools")
			.unwrap()
	};
	let hello = rpc(
		"runtime.hello",
		json!({
			"protocolMajor":1,"protocolMinor":2,"clientBuild":"test",
			"supportedFeatures":["postgresql","query.execute","query.explain","result.fetchPage","result.export"]
		}),
	);
	assert_eq!(
		hello["result"]["protocolMinor"],
		crate::protocol::PROTOCOL_MINOR
	);
	let opened = rpc("connection.open", fixture_params());
	let session = &opened["result"];
	let query = |mode: &str, sql: &str| {
		json!({
			"sessionId":session["sessionId"],"sessionGeneration":session["sessionGeneration"],
			"mode":mode,"sql":sql,"timeoutMs":5000,"maxInitialRows":1
		})
	};
	let denied = rpc(
		"query.execute",
		query("explain", "UPDATE public.source_marker SET label='x'"),
	);
	assert_eq!(denied["error"]["data"]["kind"], "READ_ONLY_DENIED");
	let mut export = json!({
		"sessionId":session["sessionId"],"sessionGeneration":session["sessionGeneration"],
		"format":"json","cursor":null
	});
	for (mode,sql) in [
		("explain","SELECT pg_sleep(20) FROM public.source_marker"),
		("statement","SELECT id, amount, n, repeat('雪',128) AS label FROM analytics.events CROSS JOIN generate_series(1,1001) AS g(n)"),
	] {
		let response = rpc("query.execute",query(mode,sql));
		export["executionId"]=response["result"]["executionId"].clone();
		let state=rpc("query.getState",json!({"executionId":export["executionId"]}));
		assert_eq!(state["result"]["state"],"completed");
		export["resultId"]=state["result"]["resultIds"][0].clone();
		let page = rpc("result.fetchPage",json!({"resultId":export["resultId"],"cursor":null,"limit":1}));
		if mode=="explain" {
			assert_eq!(page["result"]["rows"][0][0]["type"],"string");
			assert_eq!(rpc("result.export",export.clone())["error"]["data"]["kind"],"INVALID_PARAMS");
		} else {
			assert_eq!(page["result"]["hasMore"],true);
		}
	}
	let mut stale = export.clone();
	stale["sessionGeneration"] = json!(999);
	assert_eq!(
		rpc("result.export", stale)["error"]["data"]["kind"],
		"INVALID_SESSION"
	);
	let mut text = String::new();
	loop {
		let reply = rpc("result.export", export.clone());
		assert_eq!(reply["result"]["rowCount"], 1001);
		let chunk = reply["result"]["text"].as_str().unwrap();
		assert!(chunk.len() <= 256 * 1024);
		text.push_str(chunk);
		if reply["result"]["hasMore"] == false {
			break;
		}
		export["cursor"] = reply["result"]["nextCursor"].clone();
	}
	assert!(text.len() > 256 * 1024);
	let data: Value = serde_json::from_str(&text).unwrap();
	assert_eq!(data["rows"].as_array().unwrap().len(), 1001);
	assert_eq!(data["rows"][1000][0]["text"], "9223372036854775807");
	assert_eq!(
		data["rows"][1000][1]["text"],
		"123456789012345678901.1234567890"
	);
	let closed = rpc(
		"connection.close",
		json!({
			"sessionId":session["sessionId"],"sessionGeneration":session["sessionGeneration"]
		}),
	);
	assert!(closed.get("result").is_some());
	assert_eq!(
		rpc("result.export", export)["error"]["data"]["kind"],
		"INVALID_SESSION"
	);
}
