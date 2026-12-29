/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! Only the owning session worker drives this socket. A query runs in a new
//! READ ONLY transaction or in the explicit, repeatable-read snapshot it owns.
//! A confirmed write transaction has a separate entry point and state.

use crate::remote::Target;
use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::TryStreamExt;
use postgres_native_tls::MakeTlsConnector;
use serde_json::{json, Map, Value};
use tokio::runtime::{Builder, Runtime};
use tokio::time::{sleep, timeout};
use tokio_postgres::{
	config::SslMode, error::Severity, Client, Config, SimpleQueryMessage, Transaction,
};

use crate::binding::Binding;
use crate::error::{ErrorKind, Rollback, RpcError};
use crate::worker::{
	Collected, MetadataCall, Outcome, State, Stop, MAX_RESULT_BYTES, MAX_RESULT_ROWS,
};
use crate::write;

mod metadata;
mod schema;

#[cfg(test)]
pub(crate) mod tests;
mod values;

pub(crate) use crate::readonly::postgres as validate;
pub(crate) const DRIVER: &str = "postgresql";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, PartialEq, Eq)]
enum TransactionState {
	Idle,
	Active,
	Writable,
	Failed,
	Lost,
}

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
	let fatal = error.as_db_error().and_then(|e| e.parsed_severity());
	let kind = match code {
		_ if code.starts_with("28") => ErrorKind::AuthFailed,
		_ if matches!(fatal, Some(Severity::Fatal | Severity::Panic)) => {
			ErrorKind::NetworkUnreachable
		}
		"25006" => ErrorKind::ReadOnlyDenied,
		"42501" => ErrorKind::PermissionDenied,
		"57014" => ErrorKind::QueryTimeout,
		"57P01" | "57P02" | "57P03" => ErrorKind::NetworkUnreachable,
		_ if code.starts_with("08") => ErrorKind::NetworkUnreachable,
		_ if code.starts_with("53") || code.starts_with("54") => ErrorKind::ResourceLimit,
		_ => ErrorKind::SqlSyntax,
	};
	RpcError::new(kind).with_sql_state(code)
}

impl Target<'_> {
	fn config(self) -> Config {
		// No URI, environment, pgpass or default host/user resolution.
		let mut config = Config::new();
		config
			.host(self.host)
			.port(self.port)
			.dbname(self.database)
			.user(self.user)
			.ssl_mode(if self.tls {
				SslMode::Require
			} else {
				SslMode::Disable
			})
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
	transaction: Cell<TransactionState>,
	production: bool,
	tls: MakeTlsConnector,
	connection: RefCell<Option<tokio::task::JoinHandle<()>>>,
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
	let config = Target::parse(params, open, DRIVER)?.config();
	let tls = MakeTlsConnector::new(
		native_tls::TlsConnector::new().map_err(|_| RpcError::new(ErrorKind::TlsError))?,
	);
	connect_with_tls(config, tls)
}

fn connect_with_tls(config: Config, tls: MakeTlsConnector) -> Result<Database, RpcError> {
	let production = config.get_hosts().iter().any(
		|host| matches!(host, tokio_postgres::config::Host::Tcp(name) if write::production(name)),
	) || config.get_user().is_some_and(write::production)
		|| config.get_dbname().is_some_and(write::production);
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
		transaction: Cell::new(TransactionState::Idle),
		production,
		connection: RefCell::new(Some(connection)),
		tls,
		closing: Arc::new(AtomicBool::new(false)),
		version,
		elapsed_ms: started.elapsed().as_millis() as u64,
	})
}

impl Database {
	fn discard(&self) {
		self.transaction.set(TransactionState::Lost);
		if let Some(connection) = self.connection.borrow_mut().take() {
			connection.abort();
			// The single-thread runtime would otherwise park with the socket
			// (and possibly its server transaction) open until the next request.
			let _ = self.runtime.block_on(connection);
		}
	}

	fn require(&self, expected: TransactionState) -> Result<(), RpcError> {
		match self.transaction.get() {
			TransactionState::Lost => Err(RpcError::new(ErrorKind::NetworkUnreachable)),
			state if state == expected => Ok(()),
			_ => Err(RpcError::new(ErrorKind::InvalidSession)),
		}
	}

	pub(crate) fn begin_transaction(&self, writable: bool) -> Result<(), RpcError> {
		self.require(TransactionState::Idle)?;
		if writable && self.production {
			return Err(write::denied());
		}
		let client = self.client.borrow();
		let sql = if writable {
			"BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE; SET LOCAL search_path=pg_catalog,public; SAVEPOINT nyala_owner"
		} else {
			"BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SELECT 1; SAVEPOINT nyala_owner"
		};
		let result = self
			.runtime
			.block_on(async { timeout(CONTROL_TIMEOUT, client.batch_execute(sql)).await });
		if !matches!(result, Ok(Ok(()))) {
			self.discard();
			return Err(RpcError::new(ErrorKind::NetworkUnreachable));
		}
		self.transaction.set(if writable {
			TransactionState::Writable
		} else {
			TransactionState::Active
		});
		Ok(())
	}

	pub(crate) fn write(&self, op: write::Operation<'_>) -> Result<u64, RpcError> {
		self.require(TransactionState::Writable)?;
		let mut client = &*self.client.borrow();
		let result = self.runtime.block_on(async {
			tokio::select! {
				result = timeout(write::TIMEOUT, write::network(&mut client, write::Driver::Postgres, op)) =>
					result.unwrap_or_else(|_| Err(RpcError::new(ErrorKind::QueryTimeout))),
				_ = self.wait_for_stop(None) => Err(RpcError::new(ErrorKind::RuntimeLost)),
			}
		});
		if let Err(error) = &result {
			if crate::transaction::connection_lost(error.kind) {
				self.discard();
			} else {
				self.transaction.set(TransactionState::Failed);
			}
		}
		result
	}

	pub(crate) fn commit_transaction(&self) -> Result<(), RpcError> {
		if self.transaction.get() != TransactionState::Writable {
			self.require(TransactionState::Active)?;
		}
		self.finish_transaction(true)
	}

	pub(crate) fn rollback_transaction(&self) -> Result<(), RpcError> {
		if !matches!(
			self.transaction.get(),
			TransactionState::Failed | TransactionState::Writable
		) {
			self.require(TransactionState::Active)?;
		}
		self.finish_transaction(false)
	}

	fn finish_transaction(&self, commit: bool) -> Result<(), RpcError> {
		let client = self.client.borrow();
		let result = self.runtime.block_on(async {
			timeout(CONTROL_TIMEOUT, async {
				if commit {
					// COMMIT in an aborted transaction silently returns a ROLLBACK
					// tag. Require the original live savepoint before committing.
					client
						.batch_execute("RELEASE SAVEPOINT nyala_owner")
						.await?;
					client.simple_query("COMMIT").await
				} else {
					client.simple_query("ROLLBACK").await
				}
			})
			.await
		});
		if !matches!(&result, Ok(Ok(messages)) if matches!(messages.as_slice(), [SimpleQueryMessage::CommandComplete(_)]))
		{
			self.discard();
			return Err(RpcError::new(ErrorKind::UnknownCommitStatus));
		}
		self.transaction.set(TransactionState::Idle);
		Ok(())
	}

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
		self.require(TransactionState::Idle)?;
		let client = self.client.borrow();
		let result = self.runtime.block_on(async {
			tokio::select! {
				biased;
				_ = self.wait_for_stop(None) => Err(RpcError::new(ErrorKind::QueryCancelled)),
				result = timeout(Duration::from_secs(12),metadata::read(&client,call,params)) =>
					result.unwrap_or_else(|_| Err(RpcError::new(ErrorKind::NetworkUnreachable))),
			}
		});
		if result
			.as_ref()
			.is_err_and(|e| e.kind == ErrorKind::NetworkUnreachable)
		{
			self.discard();
		}
		result
	}

	/// The worker has already validated the original query. Only this fixed
	/// prefix may introduce EXPLAIN. ANALYZE is off by default.
	pub(crate) fn explain(&self, sql: &str, duration: Duration, stop: &AtomicU8) -> Outcome {
		let plan = format!("EXPLAIN (FORMAT JSON) {sql}");
		self.execute_bounded(
			&plan,
			duration,
			stop,
			crate::worker::MAX_PLAN_BYTES,
			false,
			&[],
		)
	}

	pub(crate) fn execute(&self, sql: &str, duration: Duration, stop: &AtomicU8) -> Outcome {
		self.execute_bound(sql, duration, stop, false, &[])
	}

	pub(crate) fn execute_in_transaction(
		&self,
		sql: &str,
		duration: Duration,
		stop: &AtomicU8,
	) -> Outcome {
		self.execute_bound(sql, duration, stop, true, &[])
	}

	pub(crate) fn execute_bound(
		&self,
		sql: &str,
		duration: Duration,
		stop: &AtomicU8,
		manual: bool,
		bindings: &[Binding],
	) -> Outcome {
		self.execute_bounded(sql, duration, stop, MAX_RESULT_BYTES, manual, bindings)
	}

	fn execute_bounded(
		&self,
		sql: &str,
		duration: Duration,
		stop: &AtomicU8,
		budget: usize,
		manual: bool,
		bindings: &[Binding],
	) -> Outcome {
		let started = Instant::now();
		let mut client = self.client.borrow_mut();
		let cancel = client.cancel_token();
		let result = self.runtime.block_on(async {
			let run = async {
				if manual {
					self.require(TransactionState::Active)?;
					validate(sql)?;
					collect(&client, None, sql, duration, stop, budget, bindings).await
				} else {
					self.require(TransactionState::Idle)?;
					run(&mut client, sql, duration, stop, budget, bindings).await
				}
			};
			tokio::pin!(run);
			tokio::select! {
				result = &mut run => result,
				// PostgreSQL enforces statement_timeout itself. Sending an additional
				// CancelRequest at that instant risks cancelling the next query.
				_ = self.wait_for_stop(Some(stop)) => {
					// A cancel is advisory. Await the outcome before allowing
					// the next operation (only ROLLBACK on a failed manual query).
					let _ = timeout(Duration::from_secs(1),cancel.cancel_query(self.tls.clone())).await;
					timeout(Duration::from_secs(2),&mut run).await
						.unwrap_or_else(|_| Err(RpcError::new(ErrorKind::NetworkUnreachable)))
				}
				_ = sleep(duration + Duration::from_secs(2)) => {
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
				let implicit = !manual && error.kind != ErrorKind::InvalidSession;
				if error.kind == ErrorKind::QueryTimeout && Stop::load(stop) == Stop::Cancelled {
					error.kind = ErrorKind::QueryCancelled;
				}
				let state = match error.kind {
					ErrorKind::QueryTimeout | ErrorKind::QueryCancelled => State::Cancelled,
					ErrorKind::NetworkUnreachable => State::Unknown,
					_ => State::Failed,
				};
				if state == State::Unknown {
					self.discard();
				} else if manual && self.transaction.get() == TransactionState::Active {
					self.transaction.set(TransactionState::Failed);
				}
				Outcome {
					state,
					results: vec![],
					elapsed_ms,
					error: Some(error),
					rollback: implicit.then_some(if state == State::Unknown {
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
	bindings: &[Binding],
) -> Result<Collected, RpcError> {
	let tx = client
		.build_transaction()
		.read_only(true)
		.start()
		.await
		.map_err(pg_error)?;
	let result = collect(
		tx.client(),
		Some(&tx),
		sql,
		duration,
		stop,
		budget,
		bindings,
	)
	.await;
	tx.rollback().await.map_err(pg_error)?;
	result
}

async fn collect(
	client: &Client,
	tx: Option<&Transaction<'_>>,
	sql: &str,
	duration: Duration,
	stop: &AtomicU8,
	mut budget: usize,
	bindings: &[Binding],
) -> Result<Collected, RpcError> {
	// Acquire a snapshot before user SQL so that read-only cannot be switched off.
	// Only a validated integer enters this trusted batch. User text always goes
	// through extended Parse, which PostgreSQL restricts to a single statement.
	let deadline = Instant::now() + duration;
	client
		.batch_execute(&format!(
			"SET LOCAL statement_timeout = {}; SELECT 1",
			duration.as_millis()
		))
		.await
		.map_err(pg_error)?;
	let statement = client.prepare(sql).await.map_err(pg_error)?;
	if statement.params().len() != bindings.len() || statement.columns().is_empty() {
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
	// Transaction<'_> borrows the client for its lifetime. Across worker calls,
	// use a transaction-scoped SQL cursor instead, still via single-statement
	// extended Parse and the same bounded fetch loop. Never batch user input.
	let parameters: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = bindings
		.iter()
		.map(|v| v as &(dyn tokio_postgres::types::ToSql + Sync))
		.collect();
	let portal = if let Some(tx) = tx {
		Some((
			tx,
			tx.bind(&statement, &parameters).await.map_err(pg_error)?,
		))
	} else {
		client
			.execute(
				&format!("DECLARE nyala_rows NO SCROLL CURSOR FOR {sql}"),
				&parameters,
			)
			.await
			.map_err(pg_error)?;
		None
	};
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
		let stream = if let Some((tx, portal)) = &portal {
			tx.query_portal_raw(portal, batch as i32).await
		} else {
			let fetch = format!("FETCH FORWARD {batch} FROM nyala_rows");
			client.query_raw(&fetch, std::iter::empty::<&i32>()).await
		}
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
		if stream
			.rows_affected()
			.is_some_and(|n| portal.is_some() || n < batch as u64)
		{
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
		client
			.batch_execute(&format!("SET LOCAL statement_timeout = {remaining}"))
			.await
			.map_err(pg_error)?;
	}
	if portal.is_none() {
		client
			.batch_execute("CLOSE nyala_rows")
			.await
			.map_err(pg_error)?;
	}
	Ok(Collected {
		columns,
		rows,
		stream: None,
	})
}

impl write::Network for &Client {
	async fn control(&mut self, sql: &'static str) -> Result<(), RpcError> {
		self.batch_execute(sql).await.map_err(pg_error)
	}

	async fn execute(&mut self, item: &write::Statement) -> Result<u64, RpcError> {
		let statement = self.prepare(&item.sql).await.map_err(pg_error)?;
		if statement.params().len() != item.bindings.len() || !statement.columns().is_empty() {
			return Err(invalid());
		}
		let parameters: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = item
			.bindings
			.iter()
			.map(|v| v as &(dyn tokio_postgres::types::ToSql + Sync))
			.collect();
		Client::execute(self, &statement, &parameters)
			.await
			.map_err(pg_error)
	}
}
