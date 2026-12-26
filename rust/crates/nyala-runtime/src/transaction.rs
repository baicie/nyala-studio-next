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
use serde_json::{json, Map, Value};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Action {
	Begin,
	Commit,
	Rollback,
}

impl Action {
	pub(crate) fn from_method(method: &str) -> Option<Self> {
		match method {
			"transaction.begin" => Some(Self::Begin),
			"transaction.commit" => Some(Self::Commit),
			"transaction.rollback" => Some(Self::Rollback),
			_ => None,
		}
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

	pub(crate) fn available(&self) -> Result<(), RpcError> {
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

	pub(crate) fn check_query(
		&self,
		params: &Map<String, Value>,
		busy: bool,
	) -> Result<(), RpcError> {
		self.available()?;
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

	pub(crate) fn reserve(
		&mut self,
		action: Action,
		params: &Map<String, Value>,
		request: &str,
		session: &str,
	) -> Result<(), RpcError> {
		self.available()?;
		if params.keys().any(|key| {
			!matches!(
				key.as_str(),
				"sessionId" | "sessionGeneration" | "ownerId" | "transactionId"
			)
		}) {
			return Err(invalid("unexpected transaction parameter"));
		}
		if action == Action::Begin {
			if self.owner.is_some() || params.contains_key("transactionId") {
				return Err(invalid("a transaction already exists or was supplied"));
			}
			let tab = checked_id(params, "ownerId")?;
			self.issued += 1;
			// Runtime-scoped session prefix plus two unambiguous decimal counters.
			self.owner = Some(Owner {
				tab: tab.to_owned(),
				id: format!("tx_{}t{}", session.trim_start_matches("s_"), self.issued),
				must_rollback: false,
			});
		} else {
			self.check_owner(params, action == Action::Rollback)?;
		}
		self.pending = Some((request.to_owned(), action));
		Ok(())
	}

	pub(crate) fn finish(
		&mut self,
		request: &str,
		result: Result<(), RpcError>,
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
			let lost = matches!(
				error.kind,
				ErrorKind::UnknownCommitStatus
					| ErrorKind::NetworkUnreachable
					| ErrorKind::InvalidSession
					| ErrorKind::QueryTimeout
					| ErrorKind::RuntimeLost
					| ErrorKind::Internal
			);
			if lost || action == Action::Begin {
				self.owner = None;
				self.lost = lost;
			} else {
				owner.must_rollback = true;
			}
			return Err(if lost && action != Action::Begin {
				RpcError::new(ErrorKind::UnknownCommitStatus)
			} else {
				error
			});
		}
		let state = match action {
			Action::Begin => "active",
			Action::Commit => "committed",
			Action::Rollback => "rolledBack",
		};
		let reply = json!({"transactionId":owner.id,"state":state});
		if action != Action::Begin {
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
			let kind = if action == Action::Begin {
				ErrorKind::RuntimeLost
			} else {
				ErrorKind::UnknownCommitStatus
			};
			(request, RpcError::new(kind))
		})
	}
}
