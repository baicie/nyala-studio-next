/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! A live SQLite iterator never leaves its session thread. Only a revocable lease crosses to
//! the registry. No rewritten SQL, second connection, result file or background producer.

use std::collections::VecDeque;
use std::sync::atomic::AtomicBool;

use rusqlite::Rows;
use self_cell::{self_cell, MutBorrow};

use super::*;
use crate::protocol::{MAX_INITIAL_ROWS, MAX_RESULT_TTL_SECS};
use crate::query::{expired, row_budget};

// Rows borrows the prepared statement mutably. Keep both pinned together; dropping the cell
// resets the iterator before finalizing the statement, then the session can close its connection.
self_cell!(
	struct Reader<'db> {
		owner: MutBorrow<Statement<'db>>,
		#[not_covariant]
		dependent: Rows,
	}
);

const TARGET_PAGE_BYTES: usize = 1024 * 1024;
const MAX_PAGE_CELLS: usize = 20_000;

/// One stop flag per result, independent of other cursors and executions on the connection.
pub(super) struct Control {
	pub(super) stop: Arc<AtomicU8>,
	pub(super) busy: AtomicBool,
}

pub(crate) struct Stream(pub(super) Arc<Control>);

impl Drop for Stream {
	fn drop(&mut self) {
		Stop::request(&self.0.stop, Stop::Cancelled);
	}
}

struct BufferedRow {
	cells: Vec<Value>,
	bytes: usize,
}

pub(super) struct Cursor<'db> {
	reader: Reader<'db>,
	control: Arc<Control>,
	columns: Vec<Value>,
	buffer: VecDeque<BufferedRow>,
	budget: usize,
	initial: usize,
	prefix: String,
	position: usize,
	timeout: Duration,
	expires: Instant,
}

impl<'db> Cursor<'db> {
	pub(super) fn open(
		statement: Statement<'db>,
		job: &Job,
		index: usize,
		cursors: &mut Vec<Self>,
	) -> Result<Collected, RpcError> {
		let columns = column_objects(&statement);
		let reader = Reader::try_new(MutBorrow::new(statement), |owner| {
			owner
				.borrow_mut()
				.query(rusqlite::params_from_iter(job.request.bindings.iter()))
		})
		.map_err(|error| query_error(error, true))?;
		let initial = job.request.max_rows.min(MAX_INITIAL_ROWS as usize);
		let mut cursor = Self {
			reader,
			control: Arc::new(Control {
				stop: Stop::flag(),
				busy: AtomicBool::new(false),
			}),
			budget: row_budget(&columns)?,
			columns,
			buffer: VecDeque::new(),
			initial,
			prefix: format!("{}-{index}", job.execution),
			position: 0,
			timeout: job.request.timeout,
			expires: Instant::now() + Duration::from_secs(MAX_RESULT_TTL_SECS.into()),
		};

		// Small results keep the ordinary inline path. One lookahead distinguishes an exact
		// boundary from a live stream without counting or exhausting the rest of the query.
		let mut bytes = 0;
		loop {
			let Some(row) = cursor.read()? else {
				return Ok(Collected {
					columns: cursor.columns,
					rows: cursor.buffer.into_iter().map(|row| row.cells).collect(),
					stream: None,
				});
			};
			bytes += row.bytes;
			cursor.buffer.push_back(row);
			if cursor.buffer.len() > initial
				|| bytes > TARGET_PAGE_BYTES
				|| cursor.buffer.len() * cursor.columns.len() > MAX_PAGE_CELLS
			{
				let stream = Stream(Arc::clone(&cursor.control));
				cursors.push(cursor);
				return Ok(Collected {
					columns: Vec::new(),
					rows: Vec::new(),
					stream: Some(stream),
				});
			}
		}
	}

	fn read(&mut self) -> Result<Option<BufferedRow>, RpcError> {
		let columns = &mut self.columns;
		let first = self.position == 0 && self.buffer.is_empty();
		let mut budget = self.budget;
		let result = self.reader.with_dependent_mut(|_, rows| {
			let Some(row) = rows.next().map_err(|error| query_error(error, true))? else {
				return Ok(None);
			};
			let mut cells = Vec::with_capacity(columns.len());
			let mut payload = 0;
			for (index, column) in columns.iter_mut().enumerate() {
				let value = row
					.get_ref(index)
					.map_err(|error| query_error(error, true))?;
				payload += cell_size(&value);
				if payload > budget {
					return Err(oversize());
				}
				if first && column["nativeType"] == "ANY" {
					column["nativeType"] = json!(storage_class(&value));
				}
				cells.push(cell(value)?);
			}
			if first {
				budget = row_budget(columns)?;
			}
			let bytes = serde_json::to_vec(&cells)
				.map_err(|_| RpcError::new(ErrorKind::Internal))?
				.len()
				+ 1;
			if bytes > budget {
				return Err(oversize());
			}
			Ok(Some(BufferedRow { cells, bytes }))
		});
		self.budget = budget;
		result
	}

	pub(super) fn alive(&self) -> bool {
		Instant::now() < self.expires && Stop::load(&self.control.stop) == Stop::Running
	}

	fn token(&self) -> Option<String> {
		(self.position > 0).then(|| format!("{}-{}", self.prefix, self.position))
	}

	fn page(&mut self, limit: usize) -> Result<Value, RpcError> {
		let limit = if self.position == 0 {
			limit.min(self.initial)
		} else {
			limit
		};
		let mut rows = Vec::new();
		let mut bytes = 0;
		loop {
			if !self.alive() {
				return Err(expired());
			}
			if self.buffer.is_empty() {
				let Some(row) = self.read()? else { break };
				self.buffer.push_back(row);
			}
			let row = self.buffer.front().expect("buffer filled above");
			if !rows.is_empty()
				&& (rows.len() == limit
					|| bytes + row.bytes > self.budget.min(TARGET_PAGE_BYTES)
					|| (rows.len() + 1) * self.columns.len() > MAX_PAGE_CELLS)
			{
				break;
			}
			bytes += row.bytes;
			rows.push(Value::Array(
				self.buffer.pop_front().expect("buffer filled above").cells,
			));
			self.position += 1;
		}
		let more = !self.buffer.is_empty();
		let mut page = json!({"columns": self.columns, "hasMore": more, "nextCursor": if more { self.token() } else { None }});
		page["rows"] = Value::Array(rows);
		if !more {
			page["rowCountEstimate"] = json!(self.position);
		}
		Ok(page)
	}

	pub(super) fn fetch(
		database: &Database,
		cursors: &mut Vec<Self>,
		control: &Arc<Control>,
		token: Option<String>,
		limit: usize,
	) -> Result<Value, RpcError> {
		let index = cursors
			.iter()
			.position(|cursor| Arc::ptr_eq(&cursor.control, control))
			.ok_or_else(expired)?;
		let cursor = &mut cursors[index];
		if cursor.token() != token {
			return Err(invalid("cursor does not continue this result"));
		}
		let deadline = (Instant::now() + cursor.timeout).min(cursor.expires);
		arm(database, deadline, Arc::clone(&control.stop))?;
		let page = cursor.page(limit);
		disarm(database);
		let stopped = Stop::load(&control.stop).outcome();
		if stopped.is_some() || page.is_err() || cursor.buffer.is_empty() {
			cursors.swap_remove(index);
		}
		match stopped {
			Some((_, error)) => Err(error),
			None => page,
		}
	}
}

fn oversize() -> RpcError {
	RpcError::with_detail(
		ErrorKind::ResourceLimit,
		"a row of the result does not fit in one frame",
	)
}
