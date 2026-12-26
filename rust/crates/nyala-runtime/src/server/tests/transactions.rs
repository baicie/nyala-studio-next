/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

use super::*;

fn transaction_rpc(server: &mut Server, method: &str, params: &Value) -> Value {
	let request = json!({"jsonrpc":"2.0","id":"rq_tx","method":method,"params":params});
	let reply = answered(server, request);
	reply_to(&reply, "rq_tx").clone()
}

fn start(server: &mut Server, path: &std::path::Path) -> Value {
	let session = open(server, path);
	assert_eq!(session["capabilities"]["supportsTransactions"], true);
	json!({"sessionId":session["sessionId"],"sessionGeneration":session["sessionGeneration"],"ownerId":"tab_alpha"})
}

fn begin(server: &mut Server, key: &Value) -> Value {
	let reply = transaction_rpc(server, "transaction.begin", key);
	assert_eq!(reply["result"]["state"], "active", "{reply}");
	let mut owner = key.clone();
	owner["transactionId"] = reply["result"]["transactionId"].clone();
	assert!(owner["transactionId"].as_str().unwrap().starts_with("tx_"));
	owner
}

fn query(key: &Value, sql: &str) -> Value {
	let mut params = key.clone();
	params["mode"] = json!("statement");
	params["timeoutMs"] = json!(5000);
	params["maxInitialRows"] = json!(1);
	params["sql"] = json!(sql);
	params
}

fn session(owner: &Value) -> Value {
	json!({"sessionId":owner["sessionId"],"sessionGeneration":owner["sessionGeneration"]})
}

fn finish(server: &mut Server, params: &Value) -> Value {
	let result = transaction_rpc(server, "query.execute", params);
	assert_eq!(result["result"]["state"], "queued", "{result}");
	server.settle();
	transaction_rpc(
		server,
		"query.getState",
		&json!({"executionId":result["result"]["executionId"]}),
	)["result"]
		.clone()
}

fn denied(server: &mut Server, method: &str, params: &Value, expected: &str) {
	let response = transaction_rpc(server, method, params);
	assert_eq!(
		response["error"]["data"]["kind"], expected,
		"{method} {response}"
	);
}

#[test]
fn sqlite_control_belongs_to_one_session_generation_tab_and_transaction() {
	let dir = TempDir::new("tx-owner");
	let path = dir.database("a.db");
	let mut server = negotiated();
	let key = start(&mut server, &path);
	let other = start(&mut server, &path);
	let owner = begin(&mut server, &key);
	denied(&mut server, "transaction.begin", &key, "INVALID_PARAMS");
	denied(
		&mut server,
		"metadata.listObjects",
		&session(&key),
		"INVALID_PARAMS",
	);
	let mut wrong_session = owner.clone();
	wrong_session["sessionId"] = other["sessionId"].clone();
	wrong_session["sessionGeneration"] = other["sessionGeneration"].clone();
	let mut wrong_tab = owner.clone();
	wrong_tab["ownerId"] = json!("tab_other");
	let mut wrong_transaction = owner.clone();
	wrong_transaction["transactionId"] = json!("tx_other");
	let mut missing_owner = owner.clone();
	missing_owner.as_object_mut().unwrap().remove("ownerId");
	for bad in [
		session(&key),
		key.clone(),
		missing_owner,
		wrong_session,
		wrong_tab,
		wrong_transaction,
	] {
		denied(
			&mut server,
			"query.execute",
			&query(&bad, "SELECT 1"),
			"INVALID_PARAMS",
		);
		denied(&mut server, "transaction.commit", &bad, "INVALID_PARAMS");
		denied(&mut server, "transaction.rollback", &bad, "INVALID_PARAMS");
	}
	let mut stale = owner.clone();
	stale["sessionGeneration"] = json!(999);
	denied(&mut server, "transaction.commit", &stale, "INVALID_SESSION");
	for mode in ["script", "explain"] {
		let mut bad = query(&owner, "SELECT 1");
		bad["mode"] = json!(mode);
		denied(&mut server, "query.execute", &bad, "INVALID_PARAMS");
	}
	for sql in [
		"COMMIT",
		"ROLLBACK",
		"SAVEPOINT evil",
		"END",
		"BEGIN",
		"PRAGMA query_only = OFF",
		"ATTACH ':memory:' AS evil",
		"CREATE TEMP TABLE evil(x)",
		"EXPLAIN SELECT 1",
	] {
		denied(
			&mut server,
			"query.execute",
			&query(&owner, sql),
			"READ_ONLY_DENIED",
		);
	}
	denied(
		&mut server,
		"query.execute",
		&query(&owner, "SELECT 1; SELECT 2"),
		"INVALID_PARAMS",
	);
	assert_eq!(
		finish(&mut server, &query(&session(&other), "SELECT 1"))["state"],
		"completed"
	);
	let result = finish(&mut server, &query(&owner, "SELECT 1 UNION ALL SELECT 2"));
	assert_eq!(result["state"], "completed");
	assert_eq!(
		transaction_rpc(&mut server, "transaction.commit", &owner)["result"],
		json!({"state":"committed","transactionId":owner["transactionId"]})
	);
	let fetched = transaction_rpc(
		&mut server,
		"result.fetchPage",
		&json!({"resultId":result["resultIds"][0],"cursor":null,"limit":10}),
	);
	assert_eq!(fetched["result"]["rows"].as_array().unwrap().len(), 2);
	let second = begin(&mut server, &key);
	assert_ne!(second["transactionId"], owner["transactionId"]);
	denied(
		&mut server,
		"query.execute",
		&query(&owner, "SELECT 1"),
		"INVALID_PARAMS",
	);
	denied(
		&mut server,
		"transaction.rollback",
		&owner,
		"INVALID_PARAMS",
	);
	assert_eq!(
		transaction_rpc(&mut server, "transaction.rollback", &second)["result"]["state"],
		"rolledBack"
	);
	denied(&mut server, "transaction.commit", &second, "INVALID_PARAMS");
	denied(
		&mut server,
		"query.execute",
		&query(&session(&key), "BEGIN"),
		"READ_ONLY_DENIED",
	);
}

#[test]
fn sqlite_cursors_and_failed_transactions_require_explicit_cleanup() {
	let dir = TempDir::new("tx-cursor");
	let mut server = negotiated();
	let key = start(&mut server, &dir.database("a.db"));
	let result = finish(
		&mut server,
		&query(
			&session(&key),
			"SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3",
		),
	);
	denied(&mut server, "transaction.begin", &key, "INVALID_PARAMS");
	transaction_rpc(
		&mut server,
		"result.release",
		&json!({"resultId":result["resultIds"][0]}),
	);
	for (sql,expected) in [
		("SELECT abs(-9223372036854775808)","failed"),
		("WITH RECURSIVE t(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM t WHERE x<10001) SELECT x FROM t","failed"),
		(FOREVER,"cancelled")
	] {
		let owner=begin(&mut server,&key);
		let mut request=query(&owner,sql);
		if sql==FOREVER { request["timeoutMs"]=json!(5); }
		let result=finish(&mut server,&request);
		assert_eq!(result["state"],expected,"{result}");
		denied(&mut server,"transaction.commit",&owner,"INVALID_PARAMS");
		denied(&mut server,"query.execute",&query(&owner,"SELECT 1"),"INVALID_PARAMS");
		assert_eq!(transaction_rpc(&mut server,"transaction.rollback",&owner)["result"]["state"],"rolledBack");
	}
}

#[test]
fn sqlite_control_is_deferred_and_never_overlaps_a_query_or_another_control() {
	let dir = TempDir::new("tx-pending");
	let mut server = negotiated();
	let key = start(&mut server, &dir.database("a.db"));
	let pending = call(&mut server, "transaction.begin", key.clone());
	assert!(pending.messages.is_empty());
	for (method, params) in [
		("transaction.begin", key.clone()),
		("connection.close", session(&key)),
		("query.execute", query(&session(&key), "SELECT 1")),
	] {
		let req = json!({"jsonrpc":"2.0","id":"rq_2","method":method,"params":params});
		let reply = server.handle_payload(req.to_string().as_bytes());
		assert_eq!(
			reply_to(&reply, "rq_2")["error"]["data"]["kind"],
			"INVALID_PARAMS"
		);
	}
	let mut owner = key.clone();
	owner["transactionId"] = reply_to(&server.settle(), "rq_1")["result"]["transactionId"].clone();
	let job = transaction_rpc(&mut server, "query.execute", &query(&owner, FOREVER));
	denied(&mut server, "transaction.commit", &owner, "INVALID_PARAMS");
	denied(
		&mut server,
		"transaction.rollback",
		&owner,
		"INVALID_PARAMS",
	);
	denied(
		&mut server,
		"query.execute",
		&query(&owner, "SELECT 1"),
		"INVALID_PARAMS",
	);
	transaction_rpc(
		&mut server,
		"query.cancel",
		&json!({"executionId":job["result"]["executionId"]}),
	);
	server.settle();
	denied(&mut server, "transaction.commit", &owner, "INVALID_PARAMS");
	assert_eq!(
		transaction_rpc(&mut server, "connection.close", &session(&owner))["result"]["closed"],
		true
	);
	denied(
		&mut server,
		"transaction.rollback",
		&owner,
		"INVALID_SESSION",
	);
}

#[test]
fn unnegotiated_transaction_ids_never_downgrade_to_ordinary_queries() {
	let dir = TempDir::new("tx-negotiate");
	let mut server = Server::new();
	call(
		&mut server,
		"runtime.hello",
		hello_with(&["sqlite", "query.execute"]),
	);
	let opened = open(&mut server, &dir.database("a.db"));
	assert_eq!(opened["capabilities"]["supportsTransactions"], false);
	let mut key = session(&opened);
	key["ownerId"] = json!("tab_a");
	denied(&mut server, "transaction.begin", &key, "PROTOCOL_MISMATCH");
	key["transactionId"] = json!("tx_a");
	denied(
		&mut server,
		"query.execute",
		&query(&key, "SELECT 1"),
		"PROTOCOL_MISMATCH",
	);
}

#[test]
fn sqlite_snapshot_survives_concurrent_writes_until_the_owner_ends_it() {
	let dir = TempDir::new("tx-snapshot");
	let path = dir.wal_database("a.db");
	let writer = rusqlite::Connection::open(&path).unwrap();
	let mut server = negotiated();
	let key = start(&mut server, &path);
	let owner = begin(&mut server, &key);
	let count = |server: &mut Server, scope: &Value| {
		let mut select = query(scope, "SELECT COUNT(*) FROM customers");
		select["mode"] = json!("selection");
		let result = finish(server, &select);
		let id = result["resultIds"][0].clone();
		let page = transaction_rpc(
			server,
			"result.fetchPage",
			&json!({"resultId":id,"cursor":null,"limit":1}),
		);
		transaction_rpc(server, "result.release", &json!({"resultId":id}));
		page["result"]["rows"][0][0]["text"].clone()
	};
	assert_eq!(count(&mut server, &owner), "2");
	writer
		.execute("INSERT INTO customers(name) VALUES('Lin')", [])
		.unwrap();
	assert_eq!(count(&mut server, &owner), "2");
	assert_eq!(
		transaction_rpc(&mut server, "transaction.rollback", &owner)["result"]["state"],
		"rolledBack"
	);
	assert_eq!(count(&mut server, &session(&key)), "3");
}

#[test]
fn sqlite_finished_cursor_and_metadata_no_longer_block_begin() {
	let dir = TempDir::new("tx-metadata");
	let mut server = negotiated();
	let key = start(&mut server, &dir.database("a.db"));
	let mut metadata = session(&key);
	metadata["object"] = json!({"name":"customers"});
	let pending = call(&mut server, "metadata.describe", metadata);
	assert!(pending.messages.is_empty());
	let req = json!({"jsonrpc":"2.0","id":"rq_2","method":"transaction.begin","params":key});
	let reply = server.handle_payload(req.to_string().as_bytes());
	assert_eq!(
		reply_to(&reply, "rq_2")["error"]["data"]["kind"],
		"INVALID_PARAMS"
	);
	let done = server.settle();
	assert!(
		reply_to(&done, "rq_1")["result"]["columns"].is_array(),
		"{:?}",
		done.messages
	);

	let job = finish(
		&mut server,
		&query(&session(&key), "SELECT 1 UNION ALL SELECT 2"),
	);
	let mut fetch = json!({"resultId":job["resultIds"][0],"cursor":null,"limit":10});
	let page = transaction_rpc(&mut server, "result.fetchPage", &fetch);
	assert_eq!(page["result"]["hasMore"], true);
	fetch["cursor"] = page["result"]["nextCursor"].clone();
	assert_eq!(
		transaction_rpc(&mut server, "result.fetchPage", &fetch)["result"]["hasMore"],
		false
	);
	let owner = begin(&mut server, &key);
	assert_eq!(
		transaction_rpc(&mut server, "transaction.commit", &owner)["result"]["state"],
		"committed"
	);
}

#[test]
fn losing_the_worker_before_a_control_reply_never_acknowledges_or_retries_it() {
	for method in ["transaction.commit", "transaction.rollback"] {
		let dir = TempDir::new("tx-lost");
		let mut server = negotiated();
		let key = start(&mut server, &dir.database("a.db"));
		let owner = begin(&mut server, &key);
		assert!(call(&mut server, method, owner.clone()).messages.is_empty());
		// Fault injection: lose the sole worker after admission but before its
		// response has reached the request loop.
		let gone = server.handle_event(Event::WorkerGone {
			session: key["sessionId"].as_str().unwrap().to_owned(),
		});
		assert_eq!(gone.messages.len(), 1);
		assert_eq!(error_kind(&gone), "UNKNOWN_COMMIT_STATUS");
		assert_eq!(reply_to(&gone, "rq_1")["error"]["data"]["retryable"], false);
		assert!(server.owed.is_empty());
		assert_eq!(
			error_kind(&call(&mut server, method, owner)),
			"INVALID_SESSION"
		);
		assert_eq!(
			error_kind(&call(
				&mut server,
				"query.execute",
				query(&session(&key), "SELECT 1")
			)),
			"INVALID_SESSION"
		);
	}
}

#[test]
fn writable_sqlite_never_advertises_or_accepts_read_only_transaction_control() {
	let dir = TempDir::new("tx-writable");
	let mut server = negotiated();
	let opened = transaction_rpc(
		&mut server,
		"connection.open",
		&json!({
			"driver":"sqlite","path":text(&dir.database("a.db")),"readOnly":false
		}),
	);
	let value = &opened["result"];
	assert_eq!(value["capabilities"]["supportsTransactions"], false);
	let mut key = session(value);
	key["ownerId"] = json!("tab_writer");
	denied(&mut server, "transaction.begin", &key, "INVALID_PARAMS");
}

#[test]
fn malformed_control_requests_never_reserve_or_release_the_connection() {
	let dir = TempDir::new("tx-malformed");
	let mut server = negotiated();
	let key = start(&mut server, &dir.database("a.db"));
	for (field, value) in [
		("ownerId", json!("no-token")),
		("ownerId", json!(null)),
		("transactionId", json!("tx_client")),
		("sql", json!("SELECT 1")),
	] {
		let mut bad = key.clone();
		bad[field] = value;
		denied(&mut server, "transaction.begin", &bad, "INVALID_PARAMS");
	}
	let owner = begin(&mut server, &key);
	let mut bad = owner.clone();
	bad["extra"] = json!(true);
	denied(&mut server, "transaction.commit", &bad, "INVALID_PARAMS");
	assert_eq!(
		transaction_rpc(&mut server, "transaction.rollback", &owner)["result"]["state"],
		"rolledBack"
	);
}
