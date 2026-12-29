/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! The reader stays physically read-only. Only an authorized transaction on
//! its own worker can hold this short-lived writer. No writable connection is
//! ever loaned to the ordinary script, query, metadata or cursor code.

use super::*;
use crate::error::Rollback;
use rusqlite::config::DbConfig;
use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

// Opening and closing a second file descriptor can drop SQLite's POSIX locks.
// Use stat on Unix. On Windows a live handle pins the original file identity.
#[cfg(unix)]
type Identity = (u64, u64);
#[cfg(not(unix))]
type Identity = same_file::Handle;

fn identity(path: &Path) -> Result<Identity, RpcError> {
	#[cfg(unix)]
	{
		use std::os::unix::fs::MetadataExt;
		let metadata = fs::metadata(path).map_err(|_| write::denied())?;
		Ok((metadata.dev(), metadata.ino()))
	}
	#[cfg(not(unix))]
	same_file::Handle::from_path(path).map_err(|err| io_error(&err, "file cannot be opened"))
}

pub(super) struct Writer {
	requested: String,
	path: PathBuf,
	identity: Identity,
	connection: RefCell<Option<Connection>>,
	pub(super) interrupt: Arc<AtomicBool>,
}

pub(super) fn error(error: rusqlite::Error) -> RpcError {
	crate::worker::query_error(error, false)
}

impl Writer {
	pub(super) fn new(requested: &str, path: &Path) -> Result<Self, RpcError> {
		Ok(Self {
			requested: requested.to_owned(),
			path: path.to_owned(),
			identity: identity(path)?,
			connection: RefCell::new(None),
			interrupt: Arc::new(AtomicBool::new(false)),
		})
	}

	pub(super) fn active(&self) -> bool {
		self.connection.borrow().is_some()
	}

	pub(super) fn verify_identity(&self) -> Result<(), RpcError> {
		if resolve(&self.requested).map_err(|_| write::denied())? != self.path
			|| identity(&self.path)? != self.identity
		{
			return Err(write::denied());
		}
		Ok(())
	}

	pub(super) fn check_target(&self) -> Result<(), RpcError> {
		if write::production(&self.requested) || self.path.to_str().is_none_or(write::production) {
			return Err(write::denied());
		}
		self.verify_identity()
	}

	pub(super) fn open_writer(&self) -> Result<Connection, RpcError> {
		self.check_target()?;
		let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
			| OpenFlags::SQLITE_OPEN_NO_MUTEX
			| OpenFlags::SQLITE_OPEN_NOFOLLOW;
		let db = Connection::open_with_flags(&self.path, flags).map_err(open_error)?;
		if db.is_readonly(MAIN_DB).map_err(open_error)? {
			return Err(write::denied());
		}
		self.verify_identity()?;
		db.busy_timeout(OPEN_BUSY_TIMEOUT).map_err(open_error)?;
		db.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)
			.map_err(error)?;
		db.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)
			.map_err(error)?;
		// An unknown column in a WHERE clause must never become a string literal.
		db.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DML, false)
			.map_err(error)?;
		db.execute_batch("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE")
			.map_err(error)?;
		self.verify_identity()?;
		Ok(db)
	}

	fn begin(&self) -> Result<Connection, RpcError> {
		let mut db = self.open_writer()?;
		db.authorizer(Some(|ctx: AuthContext<'_>| {
			use AuthAction::*;
			if ctx.accessor.is_some() {
				return Authorization::Deny;
			}
			match ctx.action {
				Transaction { .. } | Savepoint { .. } | Select | Read { .. } => {
					Authorization::Allow
				}
				Insert { table_name } | Update { table_name, .. } | Delete { table_name }
					if ctx.database_name == Some("main")
						&& !table_name.to_ascii_lowercase().starts_with("sqlite_") =>
				{
					Authorization::Allow
				}
				_ => Authorization::Deny,
			}
		}))
		.map_err(error)?;
		Ok(db)
	}

	pub(super) fn transaction(
		&self,
		action: Action,
		statements: &mut [write::Statement],
	) -> Result<u64, RpcError> {
		let mut connection = self.connection.borrow_mut();
		if action == Action::WriteBegin && connection.is_none() {
			*connection = Some(self.begin()?);
			return Ok(0);
		}
		let db = connection.as_mut().ok_or_else(write::denied)?;
		if action == Action::Rollback {
			// SQLite can already have aborted on an interrupt or constraint.
			let rolled_back = db.is_autocommit() || db.execute_batch("ROLLBACK").is_ok();
			drop(connection.take());
			return if rolled_back {
				Ok(0)
			} else {
				Err(RpcError::new(ErrorKind::UnknownCommitStatus))
			};
		}
		self.verify_identity()?;
		if db.is_autocommit() {
			return Err(write::denied());
		}
		match action {
			Action::Savepoint(point) => db.execute_batch(point.sql()).map(|()| 0).map_err(error),
			Action::Commit => {
				let result = db.execute_batch("COMMIT");
				drop(connection.take());
				result
					.map(|()| 0)
					.map_err(|_| RpcError::new(ErrorKind::UnknownCommitStatus))
			}
			Action::Apply(_) => {
				write::Driver::Sqlite.compile(statements)?;
				let deadline = Instant::now() + write::TIMEOUT;
				self.interrupt.store(false, Ordering::Release);
				let stop = self.interrupt.clone();
				db.progress_handler(
					1000,
					Some(move || Instant::now() >= deadline || stop.load(Ordering::Acquire)),
				)
				.map_err(error)?;
				let mut result = apply(db, statements, deadline);
				if db.progress_handler(0, None::<fn() -> bool>).is_err() {
					result = Err(RpcError::new(ErrorKind::Internal));
				}
				if result
					.as_ref()
					.is_err_and(|e| crate::transaction::connection_lost(e.kind))
				{
					drop(connection.take());
				}
				result
			}
			_ => Err(write::denied()),
		}
	}
}

fn apply(
	db: &Connection,
	statements: &[write::Statement],
	deadline: Instant,
) -> Result<u64, RpcError> {
	db.execute_batch("SAVEPOINT nyala_batch").map_err(error)?;
	let result = (|| {
		let mut total = 0;
		for item in statements {
			if Instant::now() >= deadline {
				return Err(RpcError::new(ErrorKind::QueryTimeout));
			}
			let mut prepared = db.prepare(&item.sql).map_err(error)?;
			if prepared.readonly()
				|| prepared.column_count() != 0
				|| prepared.parameter_count() != item.bindings.len()
			{
				return Err(write::denied());
			}
			let count = prepared
				.execute(rusqlite::params_from_iter(&item.bindings))
				.map_err(error)?;
			item.count(&mut total, count as u64)?;
		}
		Ok(total)
	})();
	match result {
		Ok(total) => {
			db.execute_batch("RELEASE SAVEPOINT nyala_batch")
				.map_err(error)?;
			Ok(total)
		}
		Err(e) => {
			if !db.is_autocommit() {
				db.execute_batch("ROLLBACK TO nyala_batch; RELEASE nyala_batch")
					.map_err(error)?;
			}
			Err(e.with_rollback(Rollback::RolledBack))
		}
	}
}
