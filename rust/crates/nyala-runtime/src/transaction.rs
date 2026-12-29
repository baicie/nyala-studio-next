/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! Request-loop admission for a transaction on one session's worker. A reservation
//! covers the entire interval between dispatch and acknowledgement, including BEGIN.
//! Only worker acknowledgements advance a transaction or free its connection.
use crate::error::{ErrorKind, RpcError};
use crate::protocol::is_valid_id;
use crate::worker::State;
use crate::write::{self, Savepoint};
use serde_json::{json, Map, Value};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Action {
	Begin,
	WriteBegin,
	Schema { apply: bool },
	Apply(usize),
	Savepoint(Savepoint),
	Commit,
	Rollback,
}

impl Action {
	pub(crate) fn from_method(
		method: &str,
		params: &Map<String, Value>,
	) -> Option<Result<Self, RpcError>> {
		Some(match method {
			"transaction.begin" => Ok(Self::Begin),
			"transaction.commit" => Ok(Self::Commit),
			"transaction.rollback" => Ok(Self::Rollback),
			"write.begin" => Ok(Self::WriteBegin),
			"schema.change" => Ok(Self::Schema {
				apply: params.get("mode").and_then(Value::as_str) == Some("apply"),
			}),
			"write.apply" => Ok(Self::Apply(
				params
					.get("statements")
					.and_then(Value::as_array)
					.map_or(0, Vec::len),
			)),
			"write.savepoint" => Savepoint::parse(params.get("action")).map(Self::Savepoint),
			_ => return None,
		})
	}

	pub(crate) fn begins(self) -> bool {
		matches!(self, Self::Begin | Self::WriteBegin)
	}
}

#[derive(Default)]
pub(crate) struct Transaction {
	issued: u64,
	owner: Option<Owner>,
	pending: Option<(String, Action)>,
	closing: Option<String>,
	lost: bool,
}

struct Owner {
	tab: String,
	id: String,
	must_rollback: bool,
	writable: bool,
	savepoint: bool,
}

impl std::fmt::Debug for Transaction {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("Transaction")
			.field("active", &self.owner.is_some())
			.field("pending", &self.pending.as_ref().map(|p| p.1))
			.field("lost", &self.lost)
			.finish()
	}
}

fn invalid(message: &'static str) -> RpcError {
	RpcError::with_detail(ErrorKind::InvalidParams, message)
}

fn checked_id<'a>(params: &'a Map<String, Value>, field: &str) -> Result<&'a str, RpcError> {
	params
		.get(field)
		.and_then(Value::as_str)
		.filter(|s| is_valid_id(s))
		.ok_or_else(|| invalid("transaction and owner IDs must be contract IDs"))
}

impl Transaction {
	pub(crate) fn check_close(&self) -> Result<(), RpcError> {
		if self.pending.is_some() || self.closing.is_some() {
			return Err(invalid("a transaction control request is in progress"));
		}
		Ok(())
	}

	pub(crate) fn start_close(&mut self, request: &str) -> Result<bool, RpcError> {
		self.check_close()?;
		if self.owner.is_none() {
			return Ok(false);
		}
		self.closing = Some(request.to_owned());
		Ok(true)
	}

	pub(crate) fn closing(&self, request: &str) -> bool {
		self.closing.as_deref() == Some(request)
	}

	fn available(&self) -> Result<(), RpcError> {
		self.check_close()?;
		if self.lost {
			return Err(RpcError::with_detail(
				ErrorKind::InvalidSession,
				"the transaction connection was lost; close this session",
			));
		}
		Ok(())
	}

	pub(crate) fn check_metadata(&self) -> Result<(), RpcError> {
		self.available()?;
		if self.owner.is_some() {
			return Err(invalid("metadata is unavailable during a transaction"));
		}
		Ok(())
	}

	fn check_owner(&self, params: &Map<String, Value>, rollback: bool) -> Result<(), RpcError> {
		let tab = checked_id(params, "ownerId")?;
		let id = checked_id(params, "transactionId")?;
		let Some(owner) = self.owner.as_ref().filter(|o| o.tab == tab && o.id == id) else {
			return Err(invalid(
				"the transaction or owner does not match this session",
			));
		};
		if owner.must_rollback && !rollback {
			return Err(invalid("the transaction failed and must be rolled back"));
		}
		Ok(())
	}

	pub(crate) fn check_reader(&self) -> Result<(), RpcError> {
		self.available()?;
		if self.owner.as_ref().is_some_and(|o| o.writable) {
			return Err(invalid(
				"queries and exports cannot run inside a write transaction",
			));
		}
		Ok(())
	}

	pub(crate) fn check_query(
		&self,
		params: &Map<String, Value>,
		busy: bool,
	) -> Result<(), RpcError> {
		self.check_reader()?;
		if self.owner.is_none()
			&& !params.contains_key("ownerId")
			&& !params.contains_key("transactionId")
		{
			return Ok(());
		}
		self.check_owner(params, false)?;
		if busy
			|| !matches!(
				params.get("mode").and_then(Value::as_str),
				Some("statement" | "selection")
			) {
			return Err(invalid(
				"a transaction accepts one single statement at a time",
			));
		}
		Ok(())
	}

	/// Schema operations use the same exclusive reservation as transaction
	/// control, but never borrow or commit a manual transaction.
	pub(crate) fn reserve_schema(&mut self, request: &str, apply: bool) -> Result<(), RpcError> {
		self.available()?;
		if self.owner.is_some() {
			return Err(invalid("finish the transaction before changing the schema"));
		}
		self.pending = Some((request.to_owned(), Action::Schema { apply }));
		Ok(())
	}

	pub(crate) fn schema_response(&mut self, request: &str, error: Option<ErrorKind>) {
		if matches!(&self.pending, Some((id, Action::Schema { .. })) if id == request) {
			self.pending = None;
			// Remote schema drivers discard timed-out sockets and return
			// NetworkUnreachable or UnknownCommitStatus. A plain timeout here
			// belongs to the isolated SQLite writer, never the live reader.
			self.lost = error.is_some_and(|e| e != ErrorKind::QueryTimeout && connection_lost(e));
		}
	}

	pub(crate) fn reserve(
		&mut self,
		action: Action,
		params: &Map<String, Value>,
		request: &str,
		session: &str,
	) -> Result<Vec<write::Statement>, RpcError> {
		self.available()?;
		let writable = self.owner.as_ref().is_some_and(|o| o.writable);
		if params.keys().any(|key| !match key.as_str() {
			"sessionId" | "sessionGeneration" | "ownerId" | "transactionId" => true,
			"confirmed" => action == Action::WriteBegin || (writable && action == Action::Commit),
			"environment" => action == Action::WriteBegin,
			"statements" => matches!(action, Action::Apply(_)),
			"action" => matches!(action, Action::Savepoint(_)),
			_ => false,
		}) {
			return Err(invalid("unexpected transaction parameter"));
		}
		let mut statements = Vec::new();
		let confirmed = params.get("confirmed").and_then(Value::as_bool) == Some(true);
		if action.begins() {
			if self.owner.is_some() || params.contains_key("transactionId") {
				return Err(invalid("a transaction already exists or was supplied"));
			}
			if action == Action::WriteBegin
				&& (!confirmed
					|| !matches!(
						params.get("environment").and_then(Value::as_str),
						Some("development" | "test")
					)) {
				return Err(write::denied());
			}
			let tab = checked_id(params, "ownerId")?;
			self.issued += 1;
			// Runtime-scoped session prefix plus two unambiguous decimal counters.
			self.owner = Some(Owner {
				tab: tab.to_owned(),
				id: format!("tx_{}t{}", session.trim_start_matches("s_"), self.issued),
				must_rollback: false,
				writable: action == Action::WriteBegin,
				savepoint: false,
			});
		} else {
			self.check_owner(params, action == Action::Rollback)?;
			match action {
				Action::Apply(_) | Action::Savepoint(_) if !writable => return Err(write::denied()),
				Action::Commit if writable && !confirmed => return Err(write::denied()),
				Action::Apply(_) => {
					statements = write::parse(params.get("statements")).inspect_err(|_| {
						if let Some(owner) = self.owner.as_mut() {
							owner.must_rollback = true;
						}
					})?;
				}
				Action::Savepoint(mode)
					if self
						.owner
						.as_ref()
						.is_some_and(|o| o.savepoint == (mode == Savepoint::Create)) =>
				{
					return Err(invalid("savepoint is already active or missing"))
				}
				_ => {}
			}
		}
		self.pending = Some((request.to_owned(), action));
		Ok(statements)
	}

	pub(crate) fn finish(
		&mut self,
		request: &str,
		result: Result<u64, RpcError>,
	) -> Result<Value, RpcError> {
		let Some((_, action)) = self.pending.as_ref().filter(|(id, _)| id == request) else {
			return Err(RpcError::new(ErrorKind::Internal));
		};
		let action = *action;
		self.pending = None;
		let owner = self
			.owner
			.as_mut()
			.ok_or_else(|| RpcError::new(ErrorKind::Internal))?;
		if let Err(error) = result {
			let lost = connection_lost(error.kind);
			if lost || action.begins() {
				self.owner = None;
				self.lost = lost;
			} else {
				owner.must_rollback = true;
			}
			return Err(if lost && !action.begins() {
				RpcError::new(ErrorKind::UnknownCommitStatus)
			} else {
				error
			});
		}
		let state = match action {
			Action::Begin | Action::WriteBegin => "active",
			Action::Schema { .. } => return Err(RpcError::new(ErrorKind::Internal)),
			Action::Apply(count) => {
				return Ok(
					json!({"transactionId":owner.id, "affectedRows":result?, "statementCount":count}),
				)
			}
			Action::Savepoint(mode) => {
				owner.savepoint = mode != Savepoint::Release;
				return Ok(json!({"transactionId":owner.id,"active":owner.savepoint}));
			}
			Action::Commit => "committed",
			Action::Rollback => "rolledBack",
		};
		let reply = json!({"transactionId":owner.id,"state":state});
		if !action.begins() {
			self.owner = None;
		}
		Ok(reply)
	}

	pub(crate) fn query_finished(&mut self, state: State) {
		if let Some(owner) = self.owner.as_mut() {
			if state == State::Unknown {
				self.lost = true;
			}
			owner.must_rollback = state != State::Completed;
		}
	}

	pub(crate) fn worker_gone(&mut self) -> Option<(String, RpcError)> {
		self.lost = true;
		self.closing = None;
		self.owner = None;
		self.pending.take().map(|(request, action)| {
			let kind = if action.begins() || matches!(action, Action::Schema { apply: false }) {
				ErrorKind::RuntimeLost
			} else {
				ErrorKind::UnknownCommitStatus
			};
			(request, RpcError::new(kind))
		})
	}
}

pub(crate) fn connection_lost(kind: ErrorKind) -> bool {
	matches!(
		kind,
		ErrorKind::UnknownCommitStatus
			| ErrorKind::NetworkUnreachable
			| ErrorKind::InvalidSession
			| ErrorKind::QueryTimeout
			| ErrorKind::RuntimeLost
			| ErrorKind::Internal
	)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn schema_reservations_survive_unrelated_replies_and_prevent_replay() {
		for (apply, expected) in [
			(false, ErrorKind::RuntimeLost),
			(true, ErrorKind::UnknownCommitStatus),
		] {
			let mut tx = Transaction::default();
			tx.reserve_schema("rq_change", apply).unwrap();
			tx.schema_response("rq_other", None);
			assert!(tx.check_close().is_err());
			assert!(tx.check_metadata().is_err());
			assert!(tx.reserve_schema("rq_duplicate", true).is_err());
			let (id, failure) = tx.worker_gone().unwrap();
			assert_eq!(id, "rq_change");
			assert_eq!(failure.kind, expected);
			assert_eq!(
				tx.reserve_schema("rq_retry", true).unwrap_err().kind,
				ErrorKind::InvalidSession
			);
		}
	}
}
