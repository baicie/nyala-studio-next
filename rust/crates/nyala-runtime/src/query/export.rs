/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! Complete exports of retained PostgreSQL and MySQL rows. The caller owns file selection,
//! writing and cancellation. No SQL, database handle or filesystem path is used here.

use std::hash::BuildHasher;
use std::io::{self, Write};
use std::time::Instant;

use serde_json::{json, Map, Value};

use super::{expired, invalid, Executions, ResultSet};
use crate::error::{ErrorKind, RpcError};
use crate::protocol::is_valid_id;
use crate::worker::{State, MAX_RESULT_ROWS};

const MAX_CHUNK_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, Hash, PartialEq, Eq)]
enum Format {
	Csv,
	Json,
}

impl Executions {
	/// Sessions::export has already checked the driver and the open session key.
	pub(crate) fn export(&self, params: &Map<String, Value>) -> Result<Value, RpcError> {
		if params.keys().any(|key| {
			!matches!(
				key.as_str(),
				"sessionId"
					| "sessionGeneration"
					| "executionId"
					| "resultId"
					| "format"
					| "cursor"
			)
		}) {
			return Err(invalid("unexpected result.export parameter"));
		}
		let format = match params.get("format").and_then(Value::as_str) {
			Some("csv") => Format::Csv,
			Some("json") => Format::Json,
			_ => return Err(invalid("format must be csv or json")),
		};
		let id = |key: &str| {
			params
				.get(key)
				.and_then(Value::as_str)
				.filter(|s| is_valid_id(s))
				.ok_or_else(|| invalid("expected an execution and result id"))
		};
		let execution = id("executionId")?;
		let result = id("resultId")?;
		let entry = self
			.entry(execution)
			.filter(|e| e.state == State::Completed && e.result_ids.iter().any(|id| id == result))
			.ok_or_else(expired)?;
		if entry.explain {
			return Err(invalid(
				"an execution plan cannot be exported as a data result",
			));
		}
		let handle = self
			.handles
			.iter()
			.find(|h| h.id == result && h.stream.is_none() && h.expires_at > Instant::now())
			.ok_or_else(expired)?;
		if handle.rows.len() > MAX_RESULT_ROWS {
			return Err(RpcError::new(ErrorKind::ResourceLimit));
		}
		let start = match params.get("cursor") {
			Some(Value::Null) => (0, 0),
			Some(Value::String(text)) if text.len() <= 512 => handle.position(format, text)?,
			_ => return Err(invalid("expected a result.export cursor or null")),
		};
		handle.chunk(format, start)
	}
}

impl ResultSet {
	// The handle-specific tag catches stale, modified or cross-format offsets.
	// Ownership and expiry are always checked above, even on a resumed request.
	fn cursor(&self, format: Format, record: usize, offset: usize) -> String {
		let check = self
			.export_scope
			.hash_one((&self.id, format, record, offset));
		format!("{record}:{offset}:{check:016x}")
	}

	fn position(&self, format: Format, text: &str) -> Result<(usize, usize), RpcError> {
		let bad = || invalid("cursor does not continue this export");
		let mut fields = text.split(':');
		let mut index = || {
			fields
				.next()
				.and_then(|value| value.parse::<usize>().ok())
				.ok_or_else(bad)
		};
		let record = index()?;
		let offset = index()?;
		if text != self.cursor(format, record, offset) {
			return Err(bad());
		}
		Ok((record, offset))
	}

	fn chunk(&self, format: Format, (first, offset): (usize, usize)) -> Result<Value, RpcError> {
		// Record zero holds column metadata. For JSON the final record closes
		// the array and object, including for an empty result.
		let last = self.rows.len() + usize::from(format == Format::Json);
		let mut chunk = Chunk {
			bytes: Vec::new(),
			skip: offset,
			full: false,
		};
		let mut next = None;
		for record in first..=last {
			let start = chunk.bytes.len();
			let skipped = chunk.skip;
			if self.write_record(&mut chunk, format, record).is_err() {
				if !chunk.full {
					return Err(RpcError::new(ErrorKind::Internal));
				}
				// A raw UTF-8 character can span the boundary. Resume at its first byte.
				if let Err(error) = std::str::from_utf8(&chunk.bytes) {
					if error.error_len().is_some() {
						return Err(RpcError::new(ErrorKind::Internal));
					}
					chunk.bytes.truncate(error.valid_up_to());
				}
				next = Some(self.cursor(format, record, skipped + chunk.bytes.len() - start));
				break;
			}
		}
		if chunk.skip != 0 || chunk.bytes.is_empty() {
			return Err(invalid("invalid result.export position"));
		}
		let text =
			String::from_utf8(chunk.bytes).map_err(|_| RpcError::new(ErrorKind::Internal))?;
		Ok(
			json!({"text":text,"rowCount":self.rows.len(),"hasMore":next.is_some(),"nextCursor":next}),
		)
	}

	fn write_record(&self, out: &mut Chunk, format: Format, record: usize) -> io::Result<()> {
		if format == Format::Json {
			if record == 0 {
				out.write_all(b"{\"columns\":")?;
				serde_json::to_writer(&mut *out, &self.columns)?;
				return out.write_all(b",\"rows\":[");
			}
			if record > self.rows.len() {
				return out.write_all(b"]}");
			}
			if record > 1 {
				out.write_all(b",")?;
			}
			serde_json::to_writer(&mut *out, &self.rows[record - 1])?;
			return Ok(());
		}
		let fields = if record == 0 {
			&self.columns
		} else {
			&self.rows[record - 1]
		};
		for (i, cell) in fields.iter().enumerate() {
			if i > 0 {
				out.write_all(b",")?;
			}
			if record == 0 {
				quoted(out, field(cell, "name")?)?;
			} else {
				csv(out, cell)?;
			}
		}
		out.write_all(b"\r\n")
	}
}

/// A record or even a single field may be wider than the chunk. Skip the
/// already emitted prefix while encoding only the requested part into memory.
struct Chunk {
	bytes: Vec<u8>,
	skip: usize,
	full: bool,
}

impl Write for Chunk {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		let skip = self.skip.min(buf.len());
		self.skip -= skip;
		let count = (buf.len() - skip).min(MAX_CHUNK_BYTES - self.bytes.len());
		self.bytes.extend_from_slice(&buf[skip..skip + count]);
		if skip + count == 0 && !buf.is_empty() {
			self.full = true;
		}
		Ok(skip + count)
	}

	fn flush(&mut self) -> io::Result<()> {
		Ok(())
	}
}

fn field<'a>(cell: &'a Value, key: &str) -> io::Result<&'a str> {
	cell.get(key)
		.and_then(Value::as_str)
		.ok_or_else(|| io::ErrorKind::InvalidData.into())
}

fn csv(out: &mut Chunk, cell: &Value) -> io::Result<()> {
	match field(cell, "type")? {
		"null" => Ok(()),
		"string" => quoted(out, field(cell, "value")?),
		"date" | "timestampTz" => quoted(out, field(cell, "iso")?),
		"bytes" => quoted(out, field(cell, "data")?),
		"int64" | "decimal" => out.write_all(field(cell, "text")?.as_bytes()),
		"float64" | "bool" => write!(out, "{}", cell["value"]),
		_ => Err(io::ErrorKind::InvalidData.into()),
	}
}

fn quoted(out: &mut Chunk, text: &str) -> io::Result<()> {
	out.write_all(b"\"")?;
	// Quoting alone does not prevent spreadsheet formula interpretation.
	let trimmed =
		text.trim_start_matches(|c: char| c.is_whitespace() || c.is_control() || c == '\u{feff}');
	if text.starts_with(['\t', '\r', '\n'])
		|| trimmed.starts_with(['=', '+', '-', '@', '＝', '＋', '－', '＠'])
	{
		out.write_all(b"'")?;
	}
	for part in text.split_inclusive('"') {
		out.write_all(part.as_bytes())?;
		if part.ends_with('"') {
			out.write_all(b"\"")?;
		}
	}
	out.write_all(b"\"")
}
