/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

use super::*;
use crate::schema::{Plan, Target};

impl Database {
	pub(crate) fn schema(&self, plan: &Plan) -> Result<(), RpcError> {
		self.require(TransactionState::Idle)?;
		if self.production {
			return Err(write::denied());
		}
		if !plan.apply {
			return Ok(());
		}
		self.begin_transaction(true)?;
		let client = self.client.borrow();
		let result = self.runtime.block_on(async {
			tokio::select! {
				biased;
				_ = self.wait_for_stop(None) => Err(RpcError::new(ErrorKind::RuntimeLost)),
				result = timeout(write::TIMEOUT, execute(&client, plan)) => {
					result.unwrap_or_else(|_| Err(RpcError::new(ErrorKind::QueryTimeout)))
				}
			}
		});
		match result {
			Ok(()) if !self.closing.load(Ordering::Acquire) => self.commit_transaction(),
			Ok(()) => {
				self.discard();
				Err(RpcError::new(ErrorKind::RuntimeLost))
			}
			Err(e) if crate::transaction::connection_lost(e.kind) => {
				// No COMMIT was issued. Closing the socket discards the open
				// transaction. Do not reuse a timed out protocol stream.
				self.discard();
				Err(RpcError::new(ErrorKind::NetworkUnreachable))
			}
			Err(e) => {
				self.rollback_transaction()?;
				Err(e.with_rollback(Rollback::RolledBack))
			}
		}
	}
}

async fn execute(client: &Client, plan: &Plan) -> Result<(), RpcError> {
	client
		.batch_execute(
			"SET LOCAL search_path=pg_catalog;
			 SET LOCAL lock_timeout='5s';
			 SET LOCAL statement_timeout='9s'",
		)
		.await
		.map_err(pg_error)?;
	match &plan.target {
		Target::NewTable | Target::DropView => {}
		Target::View { source, replace } => {
			if *replace {
				lock(client, &plan.schema, &plan.table, "ACCESS EXCLUSIVE").await?;
				require_view(client, plan).await?;
			}
			lock(client, &plan.schema, source, "ACCESS SHARE").await?;
			ordinary_table(client, &plan.schema, source).await?;
		}
		_ => {
			// Pin the target by name before validating its catalog identity.
			lock(client, &plan.schema, &plan.table, "ACCESS EXCLUSIVE").await?;
			let oid = ordinary_table(client, &plan.schema, &plan.table).await?;
			require_member(client, oid, &plan.target).await?;
		}
	}
	// The extended protocol accepts exactly one statement.
	client
		.execute(&plan.sql, &[])
		.await
		.map(|_| ())
		.map_err(pg_error)
}

async fn lock(
	client: &Client,
	schema: &str,
	table: &str,
	mode: &'static str,
) -> Result<(), RpcError> {
	let driver = write::Driver::Postgres;
	let sql = format!(
		"LOCK TABLE ONLY {}.{} IN {mode} MODE",
		driver.quote(schema),
		driver.quote(table)
	);
	client
		.execute(&sql, &[])
		.await
		.map(|_| ())
		.map_err(pg_error)
}

async fn ordinary_table(client: &Client, schema: &str, table: &str) -> Result<u32, RpcError> {
	// Altering a table with descendants could also change an unrelated schema.
	let row = client
		.query_opt(
			"SELECT c.oid FROM pg_catalog.pg_class c
		 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
		 WHERE n.nspname=$1 AND c.relname=$2 AND c.relkind='r' AND NOT c.relispartition
		 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits
		                 WHERE inhrelid=c.oid OR inhparent=c.oid)",
			&[&schema, &table],
		)
		.await
		.map_err(pg_error)?
		.ok_or_else(write::denied)?;
	row.try_get(0).map_err(pg_error)
}

async fn require_member(client: &Client, oid: u32, target: &Target) -> Result<(), RpcError> {
	// DROP INDEX has no ON table, and DROP CONSTRAINT can otherwise
	// remove a primary key rather than the requested foreign key.
	let (sql, name) = match target {
		Target::DropIndex(name) => (
			"SELECT 1 FROM pg_catalog.pg_index i
			 JOIN pg_catalog.pg_class c ON c.oid=i.indexrelid
			 WHERE i.indrelid=$1 AND c.relname=$2 AND NOT i.indisprimary",
			name,
		),
		Target::DropForeignKey(name) => (
			"SELECT 1 FROM pg_catalog.pg_constraint
			 WHERE conrelid=$1 AND conname=$2 AND contype='f'",
			name,
		),
		Target::ChangeColumn(name) => (
			"SELECT 1 FROM pg_catalog.pg_attribute
			 WHERE attrelid=$1 AND attname=$2 AND attnum>0 AND NOT attisdropped
			 AND attidentity='' AND attgenerated=''",
			name,
		),
		_ => return Ok(()),
	};
	client
		.query_opt(sql, &[&oid, name])
		.await
		.map_err(pg_error)?
		.ok_or_else(write::denied)?;
	Ok(())
}

async fn require_view(client: &Client, plan: &Plan) -> Result<(), RpcError> {
	client
		.query_opt(
			"SELECT 1 FROM pg_catalog.pg_class c
		 JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
		 WHERE n.nspname=$1 AND c.relname=$2 AND c.relkind='v'",
			&[&plan.schema, &plan.table],
		)
		.await
		.map_err(pg_error)?
		.ok_or_else(write::denied)?;
	Ok(())
}
