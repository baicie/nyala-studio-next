/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! One expiring Workbench authorization. Neither the work directory nor an output path is a tool argument.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use super::{fields, READ};

const REQUEST_LIMIT: usize = 65536;
const RESPONSE_LIMIT: usize = 32768;
const DIALECTS: [&str; 3] = ["sqlite", "postgresql", "mysql"];
const TASKS: [&str; 6] = [
	"optimize",
	"generate",
	"schema",
	"results",
	"error",
	"translate",
];
const KINDS: [&str; 8] = [
	"sql",
	"schema",
	"index",
	"plan",
	"performance",
	"result",
	"error",
	"limitation",
];
pub(super) const UNAVAILABLE: &str = "Snapshot unavailable, expired, revoked or already answered.";
const INVALID: &str = "Check the snapshot id, cited evidence, required fields and draft size. Optimization must cite plan and schema if both are present.";

fn uuid(id: &str) -> bool {
	id.len() == 36
		&& id.bytes().enumerate().all(|(i, c)| match i {
			8 | 13 | 18 | 23 => c == b'-',
			14 => c == b'4',
			19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
			_ => c.is_ascii_digit() || matches!(c, b'a'..=b'f'),
		})
}

fn text(value: &Value, limit: usize, allow_empty: bool) -> bool {
	value.as_str().is_some_and(|s| {
		s.len() <= limit
			&& (allow_empty || !s.trim().is_empty())
			&& !s.chars().any(|c| {
				(c.is_control() && !matches!(c, '\n' | '\t' | '\r'))
					|| matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
			})
	})
}

fn allowed(value: &Value, values: &[&str]) -> bool {
	value.as_str().is_some_and(|s| values.contains(&s))
}

fn valid_request(value: &Value, id: &str) -> bool {
	fields(
		value,
		&[
			"version",
			"id",
			"expiresAt",
			"task",
			"dialect",
			"target",
			"question",
			"evidence",
		],
	) && value["version"].as_u64() == Some(1)
		&& value["id"] == id
		&& allowed(&value["task"], &TASKS)
		&& allowed(&value["dialect"], &DIALECTS)
		&& (if value["task"] == "translate" {
			allowed(&value["target"], &DIALECTS) && value["target"] != value["dialect"]
		} else {
			value.get("target").is_none()
		})
		&& text(
			&value["question"],
			2000,
			!allowed(&value["task"], &["generate", "schema"]),
		)
		&& value["evidence"].as_array().is_some_and(|items| {
			(1..=64).contains(&items.len())
				&& items.iter().enumerate().all(|(i, item)| {
					fields(item, &["id", "kind", "text"])
						&& item["id"] == format!("E{}", i + 1)
						&& allowed(&item["kind"], &KINDS)
						&& text(&item["text"], 4096, false)
				})
		})
}

fn proposal(request: &Value, mut args: Value) -> Option<Vec<u8>> {
	let evidence = request["evidence"].as_array()?;
	let refs = args["citations"].as_array()?;
	if !fields(&args, &["id", "summary", "citations", "sql", "risks"])
		|| args["id"] != request["id"]
		|| !text(&args["summary"], 4096, false)
		|| !text(&args["risks"], 2048, false)
		|| args.get("sql").is_some_and(|sql| !text(sql, 16384, false))
		|| (allowed(&request["task"], &["generate", "translate"]) && args.get("sql").is_none())
		|| refs.is_empty()
		|| refs.len() > evidence.len()
		|| refs
			.iter()
			.enumerate()
			.any(|(i, id)| refs[..i].contains(id) || !evidence.iter().any(|e| e["id"] == *id))
	{
		return None;
	}
	if request["task"] == "optimize" {
		let required = ["plan", "schema"];
		if required
			.iter()
			.all(|kind| evidence.iter().any(|e| e["kind"] == *kind))
			&& required.iter().any(|kind| {
				!evidence
					.iter()
					.any(|e| e["kind"] == *kind && refs.contains(&e["id"]))
			}) {
			return None;
		}
	}
	args["version"] = json!(1);
	let bytes = serde_json::to_vec(&args).ok()?;
	(bytes.len() <= RESPONSE_LIMIT).then_some(bytes)
}

fn is_link(meta: &fs::Metadata) -> bool {
	#[cfg(windows)]
	{
		use std::os::windows::fs::MetadataExt;
		// A directory junction is a reparse point too.
		meta.file_attributes() & 0x400 != 0
	}
	#[cfg(not(windows))]
	{
		meta.is_symlink()
	}
}

fn read_request(path: &Path) -> Option<Vec<u8>> {
	// Walk the components in order. Never follow a user-controlled symlink to a different grant.
	let mut current = PathBuf::new();
	for component in path.components() {
		match component {
			#[cfg(windows)]
			Component::Prefix(prefix) => {
				use std::path::Prefix;
				if !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)) {
					return None;
				}
				current.push(component);
				continue;
			}
			Component::Normal(_) | Component::RootDir => current.push(component),
			_ => return None,
		}
		let meta = fs::symlink_metadata(&current).ok()?;
		if is_link(&meta) || (current != path && !meta.is_dir()) {
			return None;
		}
		if current == path && (!meta.is_file() || meta.len() > REQUEST_LIMIT as u64) {
			return None;
		}
	}
	let input = File::open(path).ok()?;
	let meta = input.metadata().ok()?;
	if !meta.is_file() || meta.len() > REQUEST_LIMIT as u64 {
		return None;
	}
	#[cfg(unix)]
	{
		use std::os::unix::fs::MetadataExt;
		let entry = fs::symlink_metadata(path).ok()?;
		if meta.nlink() != 1 || (meta.dev(), meta.ino()) != (entry.dev(), entry.ino()) {
			return None;
		}
	}
	let mut bytes = Vec::new();
	input
		.take(REQUEST_LIMIT as u64 + 1)
		.read_to_end(&mut bytes)
		.ok()?;
	(bytes.len() <= REQUEST_LIMIT).then_some(bytes)
}

fn now_ms() -> Option<u64> {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.ok()?
		.as_millis()
		.try_into()
		.ok()
}

pub(super) struct Grant {
	path: PathBuf,
	bytes: Vec<u8>,
	snapshot: Value,
	expires: u64,
	deadline: Instant,
	disclosed: bool,
	closed: bool,
}

impl Grant {
	pub(super) fn open(path: PathBuf) -> Option<Self> {
		if !path.is_absolute() || path.file_name()? != "request.json" {
			return None;
		}
		let id = path.parent()?.file_name()?.to_str()?;
		if !uuid(id) {
			return None;
		}
		let bytes = read_request(&path)?;
		let snapshot: Value = serde_json::from_slice(&bytes).ok()?;
		if !valid_request(&snapshot, id) {
			return None;
		}
		let expires = snapshot["expiresAt"].as_u64()?;
		let lifetime = expires.checked_sub(now_ms()?)?;
		if !(1..=16 * 60 * 1000).contains(&lifetime) {
			return None;
		}
		let deadline = Instant::now() + Duration::from_millis(lifetime);
		Some(Self {
			path,
			bytes,
			snapshot,
			expires,
			deadline,
			disclosed: false,
			closed: false,
		})
	}

	fn current(&self) -> bool {
		!self.closed
			&& Instant::now() < self.deadline
			&& now_ms().is_some_and(|now| now < self.expires)
			&& read_request(&self.path).as_ref() == Some(&self.bytes)
			&& fs::symlink_metadata(self.path.with_file_name("response.json"))
				.is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
	}

	pub(super) fn call(&mut self, name: &str, args: Value) -> Result<String, &'static str> {
		if !self.current() {
			self.closed = true;
			return Err(UNAVAILABLE);
		}
		if name == READ {
			self.disclosed = true;
			return Ok(self.snapshot.to_string());
		}
		if !self.disclosed {
			return Err("Read the approved snapshot first.");
		}
		let bytes = proposal(&self.snapshot, args).ok_or(INVALID)?;
		self.publish(&bytes)
			.ok_or("Unable to publish the draft. Check the local grant and disk.")?;
		self.closed = true;
		Ok("Draft submitted for review. Nothing was executed.".to_owned())
	}

	fn publish(&self, bytes: &[u8]) -> Option<()> {
		// An exclusive private temporary file plus a no-replace link publishes only complete JSON.
		let tmp = self.path.with_file_name("response.tmp");
		let mut options = OpenOptions::new();
		options.write(true).create_new(true);
		#[cfg(unix)]
		{
			use std::os::unix::fs::OpenOptionsExt;
			options.mode(0o600);
		}
		let mut file = options.open(&tmp).ok()?;
		let written = file.write_all(bytes).and_then(|_| file.sync_all());
		drop(file);
		let result = if written.is_ok() && self.current() {
			fs::hard_link(&tmp, self.path.with_file_name("response.json")).ok()
		} else {
			None
		};
		let _ = fs::remove_file(tmp);
		result
	}
}
