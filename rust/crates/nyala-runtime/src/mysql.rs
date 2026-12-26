/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! MySQL 8 read-only preview. An authenticated session owns one data socket and
//! one control socket. They are never pooled, reconnected or redirected by a URL.

use crate::error::{ErrorKind, Rollback, RpcError};
use crate::remote::Target;
use crate::worker::{
	Collected, MetadataCall, Outcome, State, Stop, MAX_RESULT_BYTES, MAX_RESULT_ROWS,
};
use futures_util::TryStreamExt;
use serde_json::{json, Map, Value};
use sqlx_core::{
	column::Column, connection::ConnectOptions, error::Error, executor::Executor, query::query,
	row::Row, statement::Statement, type_info::TypeInfo,
};
use sqlx_mysql::{MySqlConnectOptions, MySqlConnection, MySqlDatabaseError, MySqlSslMode};
use std::cell::{Cell, RefCell};
use std::collections::hash_map::RandomState;
use std::hash::BuildHasher;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::runtime::{Builder, Runtime};
use tokio::time::{sleep, timeout};

mod lexical;
mod metadata;
#[cfg(test)]
mod tests;
mod values;

pub(crate) use crate::readonly::mysql as validate;
pub(crate) use lexical::ordinary_sql;
pub(crate) const DRIVER: &str = "mysql";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(7);

fn invalid() -> RpcError {
	RpcError::new(ErrorKind::InvalidParams)
}
fn lost() -> RpcError {
	RpcError::new(ErrorKind::NetworkUnreachable)
}

// Database error strings can include credentials, endpoint details, SQL or row data.
fn mysql_error(error: Error) -> RpcError {
	match error {
		Error::Tls(_) => RpcError::new(ErrorKind::TlsError),
		Error::Database(error) => {
			let Some(db) = error.try_downcast_ref::<MySqlDatabaseError>() else {
				return lost();
			};
			let kind = match db.number() {
				1045 | 1698 | 3118 => ErrorKind::AuthFailed,
				1049 => ErrorKind::InvalidParams,
				3159 => ErrorKind::TlsError,
				1044 | 1142 | 1143 | 1227 | 1370 => ErrorKind::PermissionDenied,
				1040 | 1153 | 1203 | 1226 | 1461 => ErrorKind::ResourceLimit,
				1205 | 1317 | 3024 => ErrorKind::QueryTimeout,
				1290 | 1792 => ErrorKind::ReadOnlyDenied,
				1053 | 1158..=1161 | 1927 | 2006 | 2013 | 4031 => ErrorKind::NetworkUnreachable,
				_ => ErrorKind::SqlSyntax,
			};
			let mut error = RpcError::new(kind);
			if let Some(code) = db.code().filter(|s| {
				s.len() == 5
					&& s.bytes()
						.all(|b| b.is_ascii_digit() || b.is_ascii_uppercase())
			}) {
				error = error.with_sql_state(code);
			}
			error
		}
		Error::ColumnDecode { .. } | Error::Decode(_) => RpcError::new(ErrorKind::Internal),
		_ => lost(),
	}
}

fn options(params: &Map<String, Value>, open: bool) -> Result<MySqlConnectOptions, RpcError> {
	let target = Target::parse(params, open, DRIVER)?;
	let mut options = MySqlConnectOptions::new()
		.host(target.host)
		.port(target.port)
		.username(target.user)
		.database(target.database)
		.ssl_mode(if target.tls {
			MySqlSslMode::VerifyIdentity
		} else {
			MySqlSslMode::Disabled
		})
		.charset("utf8mb4")
		.pipes_as_concat(false)
		.statement_cache_capacity(1)
		.disable_statement_logging();
	if let Some(password) = target.password {
		options = options.password(password);
	}
	Ok(options)
}

struct Pair {
	data: MySqlConnection,
	control: MySqlConnection,
	id: u64,
	uuid: String,
}

pub(crate) struct Database {
	runtime: Runtime,
	pair: RefCell<Option<Pair>>,
	database: String,
	version: String,
	elapsed_ms: u64,
	closing: Arc<AtomicBool>,
}

impl std::fmt::Debug for Database {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("MySQL").finish_non_exhaustive()
	}
}

pub(crate) fn connect(params: &Map<String, Value>, open: bool) -> Result<Database, RpcError> {
	connect_with(options(params, open)?)
}

fn connect_with(options: MySqlConnectOptions) -> Result<Database, RpcError> {
	let database = options.get_database().ok_or_else(invalid)?.to_owned();
	let start = Instant::now();
	let runtime = Builder::new_current_thread()
		.enable_all()
		.build()
		.map_err(|_| RpcError::new(ErrorKind::Internal))?;
	let result = runtime.block_on(async {
		timeout(CONNECT_TIMEOUT, authenticate(&options))
			.await
			.unwrap_or_else(|_| Err(lost()))
	});
	let (pair, version) = match result {
		Ok(connected) => connected,
		Err(error) => {
			runtime.shutdown_background();
			return Err(error);
		}
	};
	Ok(Database {
		runtime,
		pair: RefCell::new(Some(pair)),
		database,
		version,
		elapsed_ms: start.elapsed().as_millis() as u64,
		closing: Arc::new(AtomicBool::new(false)),
	})
}

async fn authenticate(options: &MySqlConnectOptions) -> Result<(Pair, String), RpcError> {
	let mut data = options.connect().await.map_err(mysql_error)?;
	data.execute("SET SESSION transaction_read_only=ON, SESSION sql_select_limit=10001, SESSION sql_mode='ONLY_FULL_GROUP_BY,STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION', SESSION time_zone='+00:00'").await.map_err(mysql_error)?;
	let row =
		query("SELECT CONNECTION_ID(),@@server_uuid,@@session.transaction_read_only,VERSION()")
			.fetch_one(&mut data)
			.await
			.map_err(mysql_error)?;
	let id: u64 = row.try_get_unchecked(0).map_err(mysql_error)?;
	let uuid: String = row.try_get_unchecked(1).map_err(mysql_error)?;
	let read_only: u64 = row.try_get_unchecked(2).map_err(mysql_error)?;
	let version: &str = row.try_get_unchecked(3).map_err(mysql_error)?;
	let version = version
		.split('-')
		.next()
		.filter(|v| {
			!v.is_empty() && v.len() <= 32 && v.bytes().all(|b| b.is_ascii_digit() || b == b'.')
		})
		.ok_or_else(lost)?
		.to_owned();
	if read_only != 1 {
		return Err(RpcError::new(ErrorKind::ReadOnlyDenied));
	}
	let mut control = options.connect().await.map_err(mysql_error)?;
	let peer = query("SELECT CONNECTION_ID(),@@server_uuid")
		.fetch_one(&mut control)
		.await
		.map_err(mysql_error)?;
	if id == 0
		|| peer.try_get_unchecked::<u64, _>(0).map_err(mysql_error)? == id
		|| uuid.len() != 36
		|| peer.try_get_unchecked::<&str, _>(1).map_err(mysql_error)? != uuid
	{
		return Err(lost());
	}
	Ok((
		Pair {
			data,
			control,
			id,
			uuid,
		},
		version,
	))
}

impl Database {
	pub(crate) fn test_result(&self) -> Value {
		json!({"ok":true,"serverVersion":self.version,"elapsedMs":self.elapsed_ms})
	}
	pub(crate) fn closing(&self) -> Arc<AtomicBool> {
		self.closing.clone()
	}
	async fn stopping(&self, stop: Option<&AtomicU8>) {
		while !self.closing.load(Ordering::Acquire)
			&& stop.is_none_or(|s| Stop::load(s) == Stop::Running)
		{
			sleep(Duration::from_millis(10)).await;
		}
	}
	pub(crate) fn metadata(
		&self,
		call: MetadataCall,
		params: &Map<String, Value>,
	) -> Result<Value, RpcError> {
		let mut holder = self.pair.borrow_mut();
		let pair = holder.as_mut().ok_or_else(lost)?;
		let result=self.runtime.block_on(async{
			tokio::select!{
				biased;
				_ = self.stopping(None)=>Err(lost()),
				r = timeout(Duration::from_secs(10),metadata::read(&mut pair.data,&self.database,call,params))=>r.unwrap_or_else(|_|Err(lost())),
			}
		});
		if result
			.as_ref()
			.is_err_and(|e| e.kind == ErrorKind::NetworkUnreachable)
		{
			holder.take();
		}
		result
	}

	/// The worker has already validated the original SELECT. Only the driver
	/// supplies EXPLAIN and its options. No user-controlled plan modifiers.
	pub(crate) fn explain(&self, sql: &str, duration: Duration, stop: &AtomicU8) -> Outcome {
		self.execute_mode(sql, duration, stop, true)
	}

	pub(crate) fn execute(&self, sql: &str, duration: Duration, stop: &AtomicU8) -> Outcome {
		self.execute_mode(sql, duration, stop, false)
	}

	fn execute_mode(
		&self,
		sql: &str,
		duration: Duration,
		stop: &AtomicU8,
		explain: bool,
	) -> Outcome {
		let started = Instant::now();
		let mut holder = self.pair.borrow_mut();
		let result = match holder.as_mut() {
			Some(pair) => self
				.runtime
				.block_on(self.run(pair, sql, duration, stop, explain)),
			None => Err(lost()),
		};
		let elapsed_ms = started.elapsed().as_millis() as u64;
		match result {
			Ok(rows) => Outcome {
				state: State::Completed,
				results: vec![rows],
				elapsed_ms,
				error: None,
				rollback: None,
			},
			Err(error) => {
				let state = match error.kind {
					ErrorKind::QueryTimeout | ErrorKind::QueryCancelled => State::Cancelled,
					ErrorKind::NetworkUnreachable => {
						holder.take();
						State::Unknown
					}
					_ => State::Failed,
				};
				Outcome {
					state,
					results: vec![],
					elapsed_ms,
					error: Some(error),
					rollback: Some(if state == State::Unknown {
						Rollback::Unknown
					} else {
						Rollback::RolledBack
					}),
				}
			}
		}
	}

	async fn run(
		&self,
		pair: &mut Pair,
		sql: &str,
		duration: Duration,
		stop: &AtomicU8,
		explain: bool,
	) -> Result<Collected, RpcError> {
		let marker = format!("/*nyala_{:016x}*/", RandomState::new().hash_one(pair.id));
		let prefix = if explain { "EXPLAIN FORMAT=JSON " } else { "" };
		let marked = format!("{marker} {prefix}{sql}");
		let interrupted = Cell::new(false);
		let running = Cell::new(false);
		let work = transaction(
			&mut pair.data,
			&marked,
			duration,
			&running,
			&interrupted,
			explain,
		);
		tokio::pin!(work);
		let reason = tokio::select! {
			biased;
			result=&mut work=>return result,
			request=timeout(duration,self.stopping(Some(stop)))=>if request.is_ok(){ErrorKind::QueryCancelled}else{ErrorKind::QueryTimeout},
		};
		interrupted.set(true);
		if running.get() {
			timeout(
				Duration::from_millis(1500),
				cancel(&mut pair.control, pair.id, &pair.uuid, &marker),
			)
			.await
			.map_err(|_| lost())??;
		}
		match timeout(Duration::from_secs(2), &mut work).await {
			// SLEEP alone can return 1 instead of an interrupted-query error.
			Ok(Ok(_)) => Err(RpcError::new(reason)),
			Ok(Err(mut error))
				if matches!(
					error.kind,
					ErrorKind::QueryTimeout | ErrorKind::QueryCancelled
				) =>
			{
				error.kind = reason;
				Err(error)
			}
			Ok(Err(error)) => Err(error),
			Err(_) => Err(lost()),
		}
	}
}

// Pin the control connection in a transaction. Refuse to send KILL unless
// both the instance and this execution's marker are visible on the same peer.
async fn cancel(
	control: &mut MySqlConnection,
	id: u64,
	uuid: &str,
	marker: &str,
) -> Result<(), RpcError> {
	control
		.execute("START TRANSACTION READ ONLY")
		.await
		.map_err(|_| lost())?;
	let seen = query(
		"SELECT ID FROM information_schema.PROCESSLIST
		 WHERE @@server_uuid=? AND ID=? AND DB=DATABASE()
		 AND COMMAND IN ('Execute','Query') AND LEFT(INFO,?)=?",
	)
	.bind(uuid)
	.bind(id)
	.bind(marker.len() as u32)
	.bind(marker)
	.fetch_optional(&mut *control)
	.await
	.map_err(|_| lost())?;
	if seen.is_none() {
		return Err(lost());
	}
	// This integer came from the data socket at authentication, never from RPC.
	control
		.execute(format!("KILL QUERY {id}").as_str())
		.await
		.map_err(|_| lost())?;
	control.execute("ROLLBACK").await.map_err(|_| lost())?;
	Ok(())
}

async fn transaction(
	data: &mut MySqlConnection,
	sql: &str,
	duration: Duration,
	running: &Cell<bool>,
	interrupted: &Cell<bool>,
	explain: bool,
) -> Result<Collected, RpcError> {
	let ceiling = duration.as_millis() + 1000;
	// MySQL 8.4 permits different server defaults. Pin the query_block
	// representation only when requesting a plan under the same deadline.
	let plan_version = if explain {
		", SESSION explain_json_format_version=1"
	} else {
		""
	};
	data.execute(format!("SET SESSION max_execution_time={ceiling}{plan_version}").as_str())
		.await
		.map_err(mysql_error)?;
	data.execute("START TRANSACTION READ ONLY")
		.await
		.map_err(mysql_error)?;
	let result = collect(data, sql, running, interrupted, explain).await;
	running.set(false);
	data.execute("ROLLBACK").await.map_err(|_| lost())?;
	result
}

async fn collect(
	data: &mut MySqlConnection,
	sql: &str,
	running: &Cell<bool>,
	interrupted: &Cell<bool>,
	explain: bool,
) -> Result<Collected, RpcError> {
	// COM_STMT_PREPARE rejects multi-statements even if the transport advertises
	// CLIENT_MULTI_STATEMENTS. Only trusted session setup uses text commands.
	let statement = data.prepare(sql).await.map_err(mysql_error)?;
	// EXPLAIN returns no column metadata during COM_STMT_PREPARE. Its
	// single JSON text field arrives only during COM_STMT_EXECUTE.
	let (columns, mut budget) = if explain {
		(
			vec![json!({"ordinal":0,"name":"EXPLAIN","nativeType":"JSON"})],
			crate::worker::MAX_PLAN_BYTES,
		)
	} else {
		if statement.columns().is_empty() {
			return Err(invalid());
		}
		let columns = statement
			.columns()
			.iter()
			.enumerate()
			.map(|(ordinal, c)| {
				let name = if c.name().is_empty() {
					format!("column{}", ordinal + 1)
				} else {
					c.name().to_owned()
				};
				json!({"ordinal":ordinal,"name":name,"nativeType":c.type_info().name()})
			})
			.collect();
		(columns, MAX_RESULT_BYTES)
	};
	if interrupted.get() {
		return Err(RpcError::new(ErrorKind::QueryCancelled));
	}
	running.set(true);
	let mut stream = statement.query().fetch(&mut *data);
	let mut rows = Vec::new();
	while let Some(row) = stream.try_next().await.map_err(mysql_error)? {
		if rows.len() == MAX_RESULT_ROWS {
			return Err(RpcError::with_detail(
				ErrorKind::ResourceLimit,
				"MySQL result exceeds 10000 rows",
			));
		}
		rows.push(values::decode(row, &mut budget)?);
	}
	if explain && (rows.len() != 1 || rows[0].len() != 1 || rows[0][0]["type"] != "string") {
		return Err(RpcError::new(ErrorKind::Internal));
	}
	Ok(Collected {
		columns,
		rows,
		stream: None,
	})
}
