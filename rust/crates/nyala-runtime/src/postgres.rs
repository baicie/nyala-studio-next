/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! A PostgreSQL connection runs only on its session worker. Each user query gets
//! an independent READ ONLY transaction and a bounded, extended-protocol portal.

use std::cell::RefCell;
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::TryStreamExt;
use postgres_native_tls::MakeTlsConnector;
use serde_json::{json, Map, Value};
use tokio::runtime::{Builder, Runtime};
use tokio::time::{sleep, timeout};
use tokio_postgres::{config::SslMode, Client, Config, Transaction};

use crate::error::{ErrorKind, Rollback, RpcError};
use crate::worker::{
	Collected, MetadataCall, Outcome, State, Stop, MAX_RESULT_BYTES, MAX_RESULT_ROWS,
};

mod metadata;
mod policy;
#[cfg(test)]
mod tests;
mod values;

pub(crate) use policy::validate;
pub(crate) const DRIVER: &str = "postgresql";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_PLAN_BYTES: usize = 1024 * 1024;

fn invalid() -> RpcError {
	RpcError::new(ErrorKind::InvalidParams)
}

// Never forward a server message or the source chain. Both may contain credentials,
// SQL, row data or user-controlled connection details.
fn pg_error(error: tokio_postgres::Error) -> RpcError {
	let Some(code) = error.code().map(|s| s.code()) else {
		// tokio-postgres exposes no public TLS/authentication error discriminant.
		return RpcError::new(match error.to_string().as_str() {
			"error performing TLS handshake" => ErrorKind::TlsError,
			"authentication error" => ErrorKind::AuthFailed,
			_ => ErrorKind::NetworkUnreachable,
		});
	};
	if code.len() != 5
		|| !code
			.bytes()
			.all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
	{
		return RpcError::new(ErrorKind::NetworkUnreachable);
	}
	let kind = match code {
		"25006" => ErrorKind::ReadOnlyDenied,
		"42501" => ErrorKind::PermissionDenied,
		"57014" => ErrorKind::QueryTimeout,
		"57P01" | "57P02" | "57P03" => ErrorKind::NetworkUnreachable,
		_ if code.starts_with("28") => ErrorKind::AuthFailed,
		_ if code.starts_with("08") => ErrorKind::NetworkUnreachable,
		_ if code.starts_with("53") || code.starts_with("54") => ErrorKind::ResourceLimit,
		_ => ErrorKind::SqlSyntax,
	};
	RpcError::new(kind).with_sql_state(code)
}

struct Target<'a> {
	host: &'a str,
	port: u16,
	database: &'a str,
	user: &'a str,
	password: Option<&'a str>,
	mode: SslMode,
}

fn valid_host(host: &str) -> bool {
	host.parse::<IpAddr>().is_ok()
		|| (host.len() <= 253
			&& host.split('.').all(|label| {
				(1..=63).contains(&label.len())
					&& !label.starts_with('-')
					&& !label.ends_with('-')
					&& label
						.bytes()
						.all(|b| b.is_ascii_alphanumeric() || b == b'-')
			}))
}

impl<'a> Target<'a> {
	fn parse(params: &'a Map<String, Value>, open: bool) -> Result<Self, RpcError> {
		if params.keys().any(|k| {
			!matches!(
				k.as_str(),
				"driver"
					| "host"
					| "port"
					| "database"
					| "user"
					| "password"
					| "sslMode"
					| "readOnly"
					| "profileId"
			)
		}) || params.get("driver").and_then(Value::as_str) != Some(DRIVER)
			|| params.get("readOnly").and_then(Value::as_bool) != Some(true)
			|| params
				.get("profileId")
				.is_some_and(|v| !open || v.as_str().is_none_or(str::is_empty))
		{
			return Err(invalid());
		}
		let host = params
			.get("host")
			.and_then(Value::as_str)
			.filter(|s| valid_host(s))
			.ok_or_else(invalid)?;
		let mode = match params.get("sslMode").and_then(Value::as_str) {
			Some("verify-full") => SslMode::Require,
			Some("disable") if matches!(host, "127.0.0.1" | "::1") => SslMode::Disable,
			_ => return Err(invalid()),
		};
		let port = params
			.get("port")
			.and_then(Value::as_u64)
			.and_then(|n| u16::try_from(n).ok())
			.filter(|n| *n != 0)
			.ok_or_else(invalid)?;
		let name = |key: &str| {
			params
				.get(key)
				.and_then(Value::as_str)
				.filter(|s| (1..=63).contains(&s.len()) && !s.chars().any(char::is_control))
				.ok_or_else(invalid)
		};
		let password = params
			.get("password")
			.map(|v| {
				v.as_str()
					.filter(|s| s.len() <= 4096 && !s.contains('\0'))
					.ok_or_else(invalid)
			})
			.transpose()?;
		Ok(Self {
			host,
			port,
			mode,
			user: name("user")?,
			database: name("database")?,
			password,
		})
	}

	fn config(self) -> Config {
		// No URI, environment, pgpass or default host/user resolution.
		let mut config = Config::new();
		config
			.host(self.host)
			.port(self.port)
			.dbname(self.database)
			.user(self.user)
			.ssl_mode(self.mode)
			.connect_timeout(CONNECT_TIMEOUT)
			.options(concat!(
				"-c default_transaction_read_only=on -c search_path=pg_catalog,public ",
				"-c standard_conforming_strings=on -c statement_timeout=10000"
			));
		if let Some(password) = self.password {
			config.password(password);
		}
		config
	}
}

pub(crate) struct Database {
	runtime: Runtime,
	client: RefCell<Client>,
	tls: MakeTlsConnector,
	connection: tokio::task::JoinHandle<()>,
	closing: Arc<AtomicBool>,
	version: String,
	elapsed_ms: u64,
}

impl std::fmt::Debug for Database {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("PostgreSQL").finish_non_exhaustive()
	}
}

pub(crate) fn connect(params: &Map<String, Value>, open: bool) -> Result<Database, RpcError> {
	let config = Target::parse(params, open)?.config();
	let tls = MakeTlsConnector::new(
		native_tls::TlsConnector::new().map_err(|_| RpcError::new(ErrorKind::TlsError))?,
	);
	connect_with_tls(config, tls)
}

fn connect_with_tls(config: Config, tls: MakeTlsConnector) -> Result<Database, RpcError> {
	let started = Instant::now();
	let runtime = Builder::new_current_thread()
		.enable_all()
		.build()
		.map_err(|_| RpcError::new(ErrorKind::Internal))?;
	let connected = runtime.block_on(async {
		timeout(CONNECT_TIMEOUT, async {
			let (client, connection) = config.connect(tls.clone()).await.map_err(pg_error)?;
			let handle = tokio::spawn(async move {
				let _ = connection.await;
			});
			let row = client.query_one(
				"SELECT current_setting('server_version_num'), current_setting('transaction_read_only')",
				&[]
			).await.map_err(pg_error)?;
			let version: &str = row.try_get(0).map_err(pg_error)?;
			let read_only: &str = row.try_get(1).map_err(pg_error)?;
			if read_only != "on" {
				return Err(RpcError::new(ErrorKind::ReadOnlyDenied));
			}
			if !(1..=8).contains(&version.len()) || !version.bytes().all(|b| b.is_ascii_digit()) {
				return Err(RpcError::new(ErrorKind::NetworkUnreachable));
			}
			Ok((client, handle, version.to_owned()))
		})
		.await
		.unwrap_or_else(|_| Err(RpcError::new(ErrorKind::NetworkUnreachable)))
	});
	let (client, connection, version) = match connected {
		Ok(connected) => connected,
		Err(error) => {
			// A platform resolver can still be blocked when the deadline expires.
			runtime.shutdown_background();
			return Err(error);
		}
	};
	Ok(Database {
		runtime,
		client: RefCell::new(client),
		connection,
		tls,
		closing: Arc::new(AtomicBool::new(false)),
		version,
		elapsed_ms: started.elapsed().as_millis() as u64,
	})
}

impl Database {
	pub(crate) fn test_result(&self) -> Value {
		json!({"ok":true,"serverVersion":self.version,"elapsedMs":self.elapsed_ms})
	}

	pub(crate) fn closing(&self) -> Arc<AtomicBool> {
		Arc::clone(&self.closing)
	}

	async fn wait_for_stop(&self, stop: Option<&AtomicU8>) {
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
		let client = self.client.borrow();
		self.runtime.block_on(async {
			tokio::select! {
				biased;
				_ = self.wait_for_stop(None) => Err(RpcError::new(ErrorKind::QueryCancelled)),
				result = timeout(Duration::from_secs(12),metadata::read(&client,call,params)) => result.unwrap_or_else(|_| {
					self.connection.abort();
					Err(RpcError::new(ErrorKind::NetworkUnreachable))
				}),
			}
		})
	}

	/// The worker has already validated the original query. Only this fixed
	/// prefix may introduce EXPLAIN. ANALYZE is off by default.
	pub(crate) fn explain(&self, sql: &str, duration: Duration, stop: &AtomicU8) -> Outcome {
		let plan = format!("EXPLAIN (FORMAT JSON) {sql}");
		self.execute_bounded(&plan, duration, stop, MAX_PLAN_BYTES)
	}

	pub(crate) fn execute(&self, sql: &str, duration: Duration, stop: &AtomicU8) -> Outcome {
		self.execute_bounded(sql, duration, stop, MAX_RESULT_BYTES)
	}

	fn execute_bounded(
		&self,
		sql: &str,
		duration: Duration,
		stop: &AtomicU8,
		budget: usize,
	) -> Outcome {
		let started = Instant::now();
		let mut client = self.client.borrow_mut();
		let cancel = client.cancel_token();
		let result = self.runtime.block_on(async {
			let run = run(&mut client, sql, duration, stop, budget);
			tokio::pin!(run);
			tokio::select! {
				result = &mut run => result,
				// PostgreSQL enforces statement_timeout itself. Sending an additional
				// CancelRequest at that instant risks cancelling the next query.
				_ = self.wait_for_stop(Some(stop)) => {
					// A cancel is advisory. Wait for the server's outcome and ROLLBACK
					// before accepting another operation on this connection.
					let _ = timeout(Duration::from_secs(1),cancel.cancel_query(self.tls.clone())).await;
					timeout(Duration::from_secs(2),&mut run).await.unwrap_or_else(|_| {
						self.connection.abort();
						Err(RpcError::new(ErrorKind::NetworkUnreachable))
					})
				}
				_ = sleep(duration + Duration::from_secs(2)) => {
					self.connection.abort();
					Err(RpcError::new(ErrorKind::NetworkUnreachable))
				}
			}
		});
		let elapsed_ms = started.elapsed().as_millis() as u64;
		match result {
			Ok(rows) => Outcome {
				state: State::Completed,
				results: vec![rows],
				elapsed_ms,
				error: None,
				rollback: None,
			},
			Err(mut error) => {
				if error.kind == ErrorKind::QueryTimeout && Stop::load(stop) == Stop::Cancelled {
					error.kind = ErrorKind::QueryCancelled;
				}
				let state = match error.kind {
					ErrorKind::QueryTimeout | ErrorKind::QueryCancelled => State::Cancelled,
					ErrorKind::NetworkUnreachable => State::Unknown,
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
}

async fn run(
	client: &mut Client,
	sql: &str,
	duration: Duration,
	stop: &AtomicU8,
	budget: usize,
) -> Result<Collected, RpcError> {
	let tx = client
		.build_transaction()
		.read_only(true)
		.start()
		.await
		.map_err(pg_error)?;
	let result = collect(&tx, sql, duration, stop, budget).await;
	tx.rollback().await.map_err(pg_error)?;
	result
}

async fn collect(
	tx: &Transaction<'_>,
	sql: &str,
	duration: Duration,
	stop: &AtomicU8,
	mut budget: usize,
) -> Result<Collected, RpcError> {
	// Acquire a snapshot before user SQL so that read-only cannot be switched off.
	// Only a validated integer enters this trusted batch. User text always goes
	// through extended Parse, which PostgreSQL restricts to a single statement.
	let deadline = Instant::now() + duration;
	tx.batch_execute(&format!(
		"SET LOCAL statement_timeout = {}; SELECT 1",
		duration.as_millis()
	))
	.await
	.map_err(pg_error)?;
	let statement = tx.prepare(sql).await.map_err(pg_error)?;
	if !statement.params().is_empty() || statement.columns().is_empty() {
		return Err(invalid());
	}
	let columns = statement
		.columns()
		.iter()
		.enumerate()
		.map(|(ordinal, column)| {
			json!({
				"ordinal":ordinal,
				"name":column.name(),
				"nativeType":column.type_().name()
			})
		})
		.collect();
	let portal = tx.bind(&statement, &[]).await.map_err(pg_error)?;
	let mut rows = Vec::new();
	// Sample one row before requesting larger batches. Dropping a portal stream
	// still drains its current batch before ROLLBACK, even after a budget error.
	let mut batch = 1;
	loop {
		if let Some((_, error)) = Stop::load(stop).outcome() {
			return Err(error);
		}
		if Instant::now() >= deadline {
			return Err(RpcError::new(ErrorKind::QueryTimeout));
		}
		let stream = tx
			.query_portal_raw(&portal, batch as i32)
			.await
			.map_err(pg_error)?;
		tokio::pin!(stream);
		let before = budget;
		while let Some(row) = stream.try_next().await.map_err(pg_error)? {
			if rows.len() == MAX_RESULT_ROWS {
				return Err(RpcError::with_detail(
					ErrorKind::ResourceLimit,
					"PostgreSQL result exceeds 10000 rows",
				));
			}
			rows.push(values::decode(row, &mut budget)?);
		}
		if stream.rows_affected().is_some() {
			break;
		}
		let bytes_per_row = ((before - budget) / batch).max(1);
		batch = (budget.min(1024 * 1024) / bytes_per_row)
			.clamp(1, 512)
			.min(MAX_RESULT_ROWS + 1 - rows.len());
		// statement_timeout restarts at each Execute. Do not give each batch
		// another full timeout window.
		let remaining = deadline
			.saturating_duration_since(Instant::now())
			.as_millis()
			.max(1);
		tx.batch_execute(&format!("SET LOCAL statement_timeout = {remaining}"))
			.await
			.map_err(pg_error)?;
	}
	Ok(Collected {
		columns,
		rows,
		stream: None,
	})
}
