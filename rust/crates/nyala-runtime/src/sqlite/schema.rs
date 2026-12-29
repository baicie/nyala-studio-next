/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

use super::writer::error;
use super::*;
use crate::error::Rollback;
use crate::schema::{Plan, Target};
use rusqlite::config::DbConfig;
use std::sync::atomic::Ordering;
use std::time::Instant;

impl Database {
	pub(crate) fn schema(&self, plan: &Plan) -> Result<(), RpcError> {
		if !self.read_only || !self.connection.is_autocommit() || self.writer.active() {
			return Err(write::denied());
		}
		self.writer.check_target()?;
		if !plan.apply {
			return Ok(());
		}
		let deadline = Instant::now() + write::TIMEOUT;
		let mut db = self.writer.open_writer()?;
		let stop = self.writer.interrupt.clone();
		let result = (|| {
			db.set_db_config(DbConfig::SQLITE_DBCONFIG_DQS_DDL, false)
				.map_err(error)?;
			db.progress_handler(
				1000,
				Some(move || Instant::now() >= deadline || stop.load(Ordering::Acquire)),
			)
			.map_err(error)?;
			validate_target(&db, plan)?;
			// DDL must update sqlite_schema. This one-use connection never
			// accepts arbitrary SQL, and is not the manual DML writer.
			db.execute(&plan.sql, []).map_err(error)?;
			validate_result(&db, plan)?;
			db.progress_handler(0, None::<fn() -> bool>)
				.map_err(error)?;
			self.writer.verify_identity()?;
			if self.writer.interrupt.load(Ordering::Acquire) {
				return Err(RpcError::new(ErrorKind::QueryCancelled));
			}
			if Instant::now() >= deadline {
				return Err(RpcError::new(ErrorKind::QueryTimeout));
			}
			Ok(())
		})();
		if let Err(e) = result {
			// Drop the private connection with its transaction still open.
			drop(db);
			return Err(e.with_rollback(Rollback::RolledBack));
		}
		db.execute_batch("COMMIT").map_err(|_| {
			RpcError::new(ErrorKind::UnknownCommitStatus).with_rollback(Rollback::Unknown)
		})
	}
}

fn validate_target(db: &Connection, plan: &Plan) -> Result<(), RpcError> {
	let table = match &plan.target {
		Target::NewTable | Target::DropView => return Ok(()),
		Target::View { source, .. } => source,
		_ => &plan.table,
	};
	// The IMMEDIATE transaction pins the catalog while validating the
	// relation and running the change. Reject virtual tables and their shadows.
	let ordinary: bool = db
		.query_row(
			"SELECT EXISTS(SELECT 1 FROM pragma_table_list()
		 WHERE schema='main' AND type='table' AND name=?1 COLLATE NOCASE)",
			[table],
			|r| r.get(0),
		)
		.map_err(error)?;
	if !ordinary {
		return Err(write::denied());
	}
	let allowed: bool = match &plan.target {
		// A standalone unique index may supply an FK parent key. SQLite
		// permits dropping it even with foreign_keys=ON, then refuses valid
		// writes to the child. Protect referenced columns, including self FKs.
		Target::DropIndex(name) => db
			.query_row(
				"SELECT EXISTS(SELECT 1 FROM pragma_index_list(?1, 'main') i
				 WHERE i.name=?2 COLLATE NOCASE AND i.origin='c'
				 AND (i.[unique]=0 OR NOT EXISTS(
				     SELECT 1 FROM pragma_table_list() t
				     JOIN pragma_foreign_key_list(t.name, 'main') fk
				     JOIN pragma_index_info(?2, 'main') k ON k.name=fk.[to] COLLATE NOCASE
				     WHERE t.schema='main' AND t.type='table' AND fk.[table]=?1 COLLATE NOCASE)))",
				[table, name],
				|r| r.get(0),
			)
			.map_err(error)?,
		// DROP TABLE runs an implicit DELETE. Refuse incoming references
		// instead of silently cascading into other tables.
		Target::DropTable => db
			.query_row(
				"SELECT NOT EXISTS(SELECT 1 FROM pragma_table_list() t
			 JOIN pragma_foreign_key_list(t.name, 'main') fk
			 WHERE t.schema='main' AND t.type='table' AND t.name<>?1 COLLATE NOCASE
			 AND fk.[table]=?1 COLLATE NOCASE)",
				[table],
				|r| r.get(0),
			)
			.map_err(error)?,
		_ => true,
	};
	if !allowed {
		return Err(write::denied());
	}
	Ok(())
}

fn validate_result(db: &Connection, plan: &Plan) -> Result<(), RpcError> {
	// SQLite can accept both CREATE VIEW and CREATE TABLE with missing
	// dependencies. Resolve them while the change can still be rolled back.
	match &plan.target {
		Target::View { .. } => {
			let view = write::Driver::Sqlite.quote(&plan.table);
			db.prepare(&format!("SELECT * FROM main.{view} LIMIT 0"))
				.map_err(error)?;
		}
		Target::NewTable => {
			let missing: bool = db
				.query_row(
					"SELECT EXISTS(SELECT 1 FROM pragma_foreign_key_list(?1, 'main') fk
				 WHERE NOT EXISTS(SELECT 1 FROM pragma_table_list() t
				 WHERE t.schema='main' AND t.type='table' AND t.name=fk.[table] COLLATE NOCASE))",
					[&plan.table],
					|r| r.get(0),
				)
				.map_err(error)?;
			if missing {
				return Err(write::denied());
			}
			// Resolve each parent key, including its uniqueness and collations.
			let table = write::Driver::Sqlite.quote(&plan.table);
			let sql = format!("PRAGMA main.foreign_key_check({table})");
			if db.prepare(&sql).map_err(error)?.exists([]).map_err(error)? {
				return Err(write::denied());
			}
		}
		_ => {}
	}
	Ok(())
}
