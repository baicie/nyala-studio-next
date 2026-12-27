/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::{serve, Grant, MAX_LINE_BYTES, PROPOSE, READ};

const ID: &str = "601b7027-3738-46a7-bf83-c10c62f7b1f9";

fn snapshot() -> Value {
	let now = SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.unwrap()
		.as_millis() as u64;
	json!({
		"version": 1, "id": ID, "expiresAt": now + 900_000,
		"dialect":"postgresql","task":"optimize","question":"检查这条查询",
		"evidence":[
			{"id":"E1","kind":"schema","text":"invoices (status)"},
			{"id":"E2","kind":"plan","text":"Seq Scan on invoices"}
		]
	})
}

fn draft() -> Value {
	json!({"id":ID, "summary":"Sequential scan", "citations":["E2","E1"],
		"sql":"CREATE INDEX invoices_status ON invoices(status);","risks":"Check selectivity."})
}

struct Fixture {
	root: PathBuf,
	request: PathBuf,
	response: PathBuf,
}

impl Fixture {
	fn new() -> Self {
		static NEXT: AtomicUsize = AtomicUsize::new(0);
		let root = std::env::temp_dir().canonicalize().unwrap().join(format!(
			"nyala-mcp-{}-{}",
			std::process::id(),
			NEXT.fetch_add(1, Ordering::Relaxed)
		));
		fs::create_dir(&root).unwrap();
		let dir = root.join(ID);
		fs::create_dir(&dir).unwrap();
		let request = dir.join("request.json");
		fs::write(&request, snapshot().to_string()).unwrap();
		Self {
			root,
			request,
			response: dir.join("response.json"),
		}
	}

	fn open(&self) -> Grant {
		Grant::open(self.request.clone()).unwrap()
	}

	fn exchange(&self, lines: &[Value]) -> Vec<Value> {
		let mut input = String::new();
		for line in lines {
			input.push_str(&line.to_string());
			input.push('\n');
		}
		let mut output = Vec::new();
		serve(self.request.clone(), input.as_bytes(), &mut output).unwrap();
		String::from_utf8(output)
			.unwrap()
			.lines()
			.map(|s| serde_json::from_str(s).unwrap())
			.collect()
	}
}

impl Drop for Fixture {
	fn drop(&mut self) {
		let _ = fs::remove_dir_all(&self.root);
	}
}

fn initialize() -> Value {
	json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}}})
}
fn ready() -> Value {
	json!({"jsonrpc":"2.0","method":"notifications/initialized"})
}
fn tool(name: &str, args: Value) -> Value {
	json!({"jsonrpc":"2.0","id":"abc","method":"tools/call","params":{"name":name,"arguments":args}})
}

#[test]
fn handshake_discloses_only_the_approved_snapshot_and_submits_exactly_one_draft() {
	let fixture = Fixture::new();
	let input = json!({"jsonrpc":"2.0","id":10,"method":"tools/list"});
	let read = tool(READ, json!({}));
	let propose = tool(PROPOSE, draft());
	let replies = fixture.exchange(&[
		read.clone(),
		initialize(),
		read.clone(),
		ready(),
		input,
		propose.clone(),
		read.clone(),
		propose.clone(),
		propose,
		read,
	]);
	assert_eq!(replies.len(), 9);
	assert_eq!(replies[0]["error"]["code"], -32002);
	assert_eq!(replies[1]["result"]["protocolVersion"], "2025-06-18");
	assert_eq!(replies[2]["error"]["code"], -32002);
	let tools = replies[3]["result"]["tools"].as_array().unwrap();
	assert_eq!(
		tools
			.iter()
			.map(|t| t["name"].as_str().unwrap())
			.collect::<Vec<_>>(),
		[READ, PROPOSE]
	);
	assert_eq!(replies[4]["result"]["isError"], true);
	assert_eq!(replies[5]["id"], "abc");
	assert_eq!(
		replies[5]["result"]["content"][0]["text"],
		fs::read_to_string(&fixture.request).unwrap()
	);
	assert_eq!(replies[6]["result"]["isError"], false);
	for reply in &replies[7..] {
		assert_eq!(reply["result"]["isError"], true);
	}
	let mut saved = draft();
	saved["version"] = json!(1);
	assert_eq!(
		fs::read_to_string(&fixture.response).unwrap(),
		saved.to_string()
	);
	assert!(!fixture.request.with_file_name("response.tmp").exists());
	assert!(fixture.open().call(READ, json!({})).is_err());
}

#[test]
fn requests_cannot_switch_snapshot_read_files_or_invoke_sql() {
	let fixture = Fixture::new();
	let replies = fixture.exchange(&[
		initialize(),
		ready(),
		tool("query.execute", json!({"sql":"SELECT 1"})),
		tool(READ, json!({"path":"other"})),
		tool(READ, json!({"connection":"unapproved"})),
		json!({"jsonrpc":"2.0","id":7,"method":"query.execute","params":{}}),
		json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":READ,"arguments":{}}}),
		json!({"jsonrpc":"2.0","id":8,"method":"ping"}),
	]);
	assert_eq!(replies.len(), 6);
	for reply in &replies[1..4] {
		assert_eq!(reply["error"]["code"], -32602);
	}
	assert_eq!(replies[4]["error"]["code"], -32601);
	assert_eq!(replies[5]["result"], json!({}));
	assert!(!format!("{replies:?}").contains("invoices"));
	assert!(!fixture.response.exists());
}

#[test]
fn invalid_bodies_and_unapproved_evidence_are_rejected() {
	let fixture = Fixture::new();
	let mut g = fixture.open();
	g.call(READ, json!({})).unwrap();
	for (key, value) in [
		("id", json!("other")),
		("citations", json!(["E1"])),
		("citations", json!(["E2"])),
		("citations", json!(["E1", "E2", "E3"])),
		("citations", json!(["E1", "E2", "E1"])),
		("summary", json!(" ")),
		("summary", json!("draft\u{2066}")),
		("sql", json!("SELECT 1\u{202e}")),
		("risks", json!("risk\u{7f}")),
		("summary", json!("x".repeat(4097))),
		("risks", json!("险".repeat(683))),
		("sql", json!(null)),
		("sql", json!("x".repeat(16385))),
		("sql", json!(format!("x{}", "\n".repeat(16383)))),
		("execute", json!(true)),
		("path", json!("../response.json")),
	] {
		let mut args = draft();
		args[key] = value;
		assert!(g.call(PROPOSE, args).is_err(), "{key}");
	}
	assert!(!fixture.response.exists());
}

#[test]
fn task_contract_enforces_question_and_draft_requirements() {
	for task in [
		"generate",
		"translate",
		"schema",
		"results",
		"error",
		"optimize",
	] {
		let fixture = Fixture::new();
		let mut value = snapshot();
		value["task"] = json!(task);
		if task == "translate" {
			value["target"] = json!("mysql");
		}
		let mut blank = value.clone();
		for question in ["", " \t\n"] {
			blank["question"] = json!(question);
			fs::write(&fixture.request, blank.to_string()).unwrap();
			assert_eq!(
				Grant::open(fixture.request.clone()).is_none(),
				matches!(task, "generate" | "schema"),
				"{task}: {question:?}"
			);
		}
		fs::write(&fixture.request, value.to_string()).unwrap();
		let mut g = fixture.open();
		g.call(READ, json!({})).unwrap();
		let mut analysis = draft();
		analysis.as_object_mut().unwrap().remove("sql");
		let result = g.call(PROPOSE, analysis);
		if matches!(task, "generate" | "translate") {
			assert!(result.is_err());
			g.call(PROPOSE, draft()).unwrap();
		} else {
			result.unwrap();
		}
	}
}

#[test]
fn invalid_versions_fields_ids_deadlines_and_oversized_snapshots_never_open() {
	let fixture = Fixture::new();
	for (key, value) in [
		("version", json!(2)),
		("id", json!("11111111-1111-4111-8111-111111111111")),
		("expiresAt", json!(1)),
		("expiresAt", json!(u64::MAX)),
		("target", json!("sqlite")),
		("task", json!("translate")),
		("task", json!("execute")),
		("dialect", json!("unknown")),
		("password", json!("sensitive")),
		("question", json!("x".repeat(2001))),
		("question", json!("query\u{202d}")),
		("evidence", json!([])),
		("evidence", json!([{"id":"E2","kind":"schema","text":"a"}])),
		("evidence", json!([{"id":"E1","kind":"other","text":"a"}])),
		(
			"evidence",
			json!([{"id":"E1","kind":"sql","text":"a","password":"sensitive"}]),
		),
	] {
		let mut body = snapshot();
		body[key] = value;
		fs::write(&fixture.request, body.to_string()).unwrap();
		assert!(Grant::open(fixture.request.clone()).is_none(), "{key}");
	}
	let mut same_dialect = snapshot();
	same_dialect["task"] = json!("translate");
	same_dialect["target"] = json!("postgresql");
	fs::write(&fixture.request, same_dialect.to_string()).unwrap();
	assert!(Grant::open(fixture.request.clone()).is_none());
	fs::write(
		&fixture.request,
		format!("{}{}", snapshot(), " ".repeat(65536)),
	)
	.unwrap();
	assert!(Grant::open(fixture.request.clone()).is_none());
}

#[test]
fn revocation_and_any_byte_change_invalidate_the_grant() {
	let fixture = Fixture::new();
	let mut g = fixture.open();
	let bytes = g.call(READ, json!({})).unwrap();
	fs::write(&fixture.request, format!("{bytes}\n")).unwrap();
	assert!(g.call(PROPOSE, draft()).is_err());
	fs::write(&fixture.request, bytes).unwrap();
	assert!(g.call(READ, json!({})).is_err());
	let mut g = fixture.open();
	g.call(READ, json!({})).unwrap();
	fs::remove_file(&fixture.request).unwrap();
	assert!(g.call(PROPOSE, draft()).is_err());
	assert!(!fixture.response.exists());
}

#[test]
fn parallel_clients_cannot_replace_an_existing_draft() {
	let fixture = Fixture::new();
	let mut first = fixture.open();
	let mut second = fixture.open();
	first.call(READ, json!({})).unwrap();
	second.call(READ, json!({})).unwrap();
	let a = std::thread::spawn(move || first.call(PROPOSE, draft()));
	let b = second.call(PROPOSE, draft());
	assert_ne!(a.join().unwrap().is_ok(), b.is_ok());
	assert!(fixture.response.is_file());
}

#[cfg(unix)]
#[test]
fn links_cannot_redirect_reads_or_writes() {
	use std::os::unix::fs::symlink;
	let fixture = Fixture::new();
	let real = fixture.root.join("original");
	fs::rename(&fixture.request, &real).unwrap();
	symlink(&real, &fixture.request).unwrap();
	assert!(Grant::open(fixture.request.clone()).is_none());
	fs::remove_file(&fixture.request).unwrap();
	fs::rename(&real, &fixture.request).unwrap();
	let mut g = fixture.open();
	g.call(READ, json!({})).unwrap();
	symlink(&real, &fixture.response).unwrap();
	assert!(g.call(PROPOSE, draft()).is_err());
	assert!(!real.exists());
}

#[test]
fn malformed_and_truncated_frames_are_never_executed() {
	let fixture = Fixture::new();
	for bytes in [
		b"oops\n".to_vec(),
		vec![b'x'; MAX_LINE_BYTES as usize + 1],
		initialize().to_string().into_bytes(),
	] {
		let mut out = Vec::new();
		serve(fixture.request.clone(), bytes.as_slice(), &mut out).unwrap();
		let response: Value = serde_json::from_slice(&out).unwrap();
		assert!(response["error"]["code"].is_number());
	}
	assert!(!fixture.response.exists());
}
