/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! MySQL DDL implicitly commits. Never issue it inside a user transaction,
//! never advertise rollback and never reuse an uncertain socket.
use super::*;
use crate::schema::{Plan, Target};

impl Database {
	pub(crate) fn schema(&self, plan: &Plan) -> Result<(), RpcError> {
		let mut holder = self.pair.borrow_mut();
		let pair = holder.as_mut().ok_or_else(lost)?;
		if self.production
			|| self.database != plan.schema
			|| pair.in_transaction()
			|| pair.writable
			|| pair.rollback_only
		{
			return Err(write::denied());
		}
		if !plan.apply {
			return Ok(());
		}
		let mut sent = false;
		let result = self.runtime.block_on(async {
			tokio::select! {
				biased;
				_ = self.stopping(None) => Err(lost()),
				result = timeout(write::TIMEOUT, execute(&mut pair.data, plan, &mut sent)) => {
					result.unwrap_or_else(|_| Err(lost()))
				}
			}
		});
		if result
			.as_ref()
			.is_err_and(|e| crate::transaction::connection_lost(e.kind))
		{
			holder.take();
			if sent {
				return Err(
					RpcError::new(ErrorKind::UnknownCommitStatus).with_rollback(Rollback::Unknown)
				);
			}
		}
		result
	}
}

async fn execute(data: &mut MySqlConnection, plan: &Plan, sent: &mut bool) -> Result<(), RpcError> {
	let settings = query(
		"SELECT @@session.lock_wait_timeout
		 WHERE @@session.transaction_read_only=1 AND @@session.autocommit=1
		 AND @@session.foreign_key_checks=1 AND BINARY DATABASE()=BINARY ?",
	)
	.bind(&plan.schema)
	.fetch_optional(&mut *data)
	.await
	.map_err(mysql_error)?
	.ok_or_else(write::denied)?;
	let lock_wait: u64 = settings.try_get_unchecked(0).map_err(mysql_error)?;
	validate(data, plan).await?;
	data.execute("SET SESSION transaction_read_only=OFF, SESSION lock_wait_timeout=8")
		.await
		.map_err(mysql_error)?;
	// Only the bounded, freshly generated SQL enters the one-statement
	// prepared protocol. A restored read-only default is part of success.
	*sent = true;
	let result = query(AssertSqlSafe(plan.sql.as_str()))
		.persistent(false)
		.execute(&mut *data)
		.await
		.map_err(mysql_error);
	data.execute(AssertSqlSafe(format!(
		"SET SESSION transaction_read_only=ON, SESSION lock_wait_timeout={lock_wait}"
	)))
	.await
	.map_err(|_| lost())?;
	result.map(|_| ())
}

async fn validate(data: &mut MySqlConnection, plan: &Plan) -> Result<(), RpcError> {
	let table = match &plan.target {
		Target::NewTable | Target::DropView => return Ok(()),
		Target::View { source, replace } => {
			if *replace {
				query(
					"SELECT 1 FROM information_schema.VIEWS
					 WHERE BINARY TABLE_SCHEMA=BINARY DATABASE() AND BINARY TABLE_NAME=BINARY ?",
				)
				.bind(&plan.table)
				.fetch_optional(&mut *data)
				.await
				.map_err(mysql_error)?
				.ok_or_else(write::denied)?;
			}
			source
		}
		_ => &plan.table,
	};
	query(
		"SELECT 1 FROM information_schema.TABLES
		 WHERE BINARY TABLE_SCHEMA=BINARY DATABASE() AND BINARY TABLE_NAME=BINARY ?
		 AND TABLE_TYPE='BASE TABLE' AND ENGINE='InnoDB'",
	)
	.bind(table)
	.fetch_optional(&mut *data)
	.await
	.map_err(mysql_error)?
	.ok_or_else(write::denied)?;
	if let Target::ChangeColumn(column) = &plan.target {
		// MODIFY replaces the entire definition. Do not silently discard
		// auto-increment, generated, key, collation or comment attributes.
		query(
			"SELECT 1 FROM information_schema.COLUMNS c JOIN information_schema.TABLES t
			 ON c.TABLE_SCHEMA=t.TABLE_SCHEMA AND c.TABLE_NAME=t.TABLE_NAME
			 WHERE BINARY c.TABLE_SCHEMA=BINARY DATABASE() AND BINARY c.TABLE_NAME=BINARY ?
			 AND BINARY c.COLUMN_NAME=BINARY ? AND c.COLUMN_KEY=''
			 AND c.DATA_TYPE IN ('int','bigint','text','varchar','float','double','decimal',
			                     'tinyint','date','timestamp')
			 AND c.EXTRA IN ('','DEFAULT_GENERATED') AND c.COLUMN_COMMENT=''
			 AND c.GENERATION_EXPRESSION='' AND c.COLUMN_TYPE NOT LIKE '%unsigned%'
			 AND (c.COLLATION_NAME IS NULL OR c.COLLATION_NAME=t.TABLE_COLLATION)",
		)
		.bind(table)
		.bind(column)
		.fetch_optional(&mut *data)
		.await
		.map_err(mysql_error)?
		.ok_or_else(write::denied)?;
	}
	Ok(())
}
