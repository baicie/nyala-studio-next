/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! Shared validation and asynchronous admission for network sessions.
use crate::error::{ErrorKind, RpcError};
use crate::metadata::{filter, kinds, limit, schema};
use crate::{mysql, postgres};
use serde_json::{json, Map, Value};
use std::net::IpAddr;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

#[derive(Debug)]
pub(crate) enum Remote {
	Postgres(Box<postgres::Database>),
	MySql(Box<mysql::Database>),
}

impl Remote {
	pub(crate) fn connect(params: &Map<String, Value>, open: bool) -> Result<Self, RpcError> {
		match params.get("driver").and_then(Value::as_str) {
			Some(postgres::DRIVER) => postgres::connect(params, open)
				.map(Box::new)
				.map(Self::Postgres),
			Some(mysql::DRIVER) => mysql::connect(params, open).map(Box::new).map(Self::MySql),
			_ => Err(invalid()),
		}
	}
	pub(crate) fn driver(&self) -> &'static str {
		match self {
			Self::Postgres(_) => postgres::DRIVER,
			Self::MySql(_) => mysql::DRIVER,
		}
	}
	pub(crate) fn test_result(&self) -> Value {
		match self {
			Self::Postgres(db) => db.test_result(),
			Self::MySql(db) => db.test_result(),
		}
	}
	pub(crate) fn closing(&self) -> Arc<AtomicBool> {
		match self {
			Self::Postgres(db) => db.closing(),
			Self::MySql(db) => db.closing(),
		}
	}
}

fn invalid() -> RpcError {
	RpcError::new(ErrorKind::InvalidParams)
}

pub(crate) fn mysql_name(value: &str, max: usize) -> bool {
	(1..=max).contains(&value.chars().count())
		&& !value.chars().any(|c| c.is_control() || c as u32 > 0xffff)
}

pub(crate) fn mysql_schema(value: &str) -> bool {
	mysql_name(value, 64) && !value.contains(['/', '\\', '.']) && !value.ends_with(' ')
}

pub(crate) struct Target<'a> {
	pub(crate) host: &'a str,
	pub(crate) port: u16,
	pub(crate) database: &'a str,
	pub(crate) user: &'a str,
	pub(crate) password: Option<&'a str>,
	pub(crate) tls: bool,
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
	pub(crate) fn parse(
		params: &'a Map<String, Value>,
		open: bool,
		driver: &str,
	) -> Result<Self, RpcError> {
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
		}) || params.get("driver").and_then(Value::as_str) != Some(driver)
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
		let tls = match params.get("sslMode").and_then(Value::as_str) {
			Some("verify-full") => true,
			Some("disable") if matches!(host, "127.0.0.1" | "::1") => false,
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
				.filter(|s| match (driver, key) {
					(mysql::DRIVER, "user") => mysql_name(s, 32),
					(mysql::DRIVER, "database") => mysql_schema(s),
					_ => (1..=63).contains(&s.len()) && !s.chars().any(char::is_control),
				})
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
			tls,
			user: name("user")?,
			database: name("database")?,
			password,
		})
	}
}

pub(crate) struct List {
	scope: Value,
	pub(crate) schema: String,
	pub(crate) kinds: Vec<&'static str>,
	pub(crate) limit: usize,
	pub(crate) filter: String,
	pub(crate) after_kind: String,
	pub(crate) after_name: String,
}

impl List {
	pub(crate) fn parse(
		params: &Map<String, Value>,
		default_schema: &str,
		driver: &str,
	) -> Result<Self, RpcError> {
		const METHOD: &str = "metadata.listObjects";
		if params.keys().any(|k| {
			!matches!(
				k.as_str(),
				"sessionId"
					| "sessionGeneration"
					| "schema"
					| "kinds"
					| "cursor"
					| "limit"
					| "filter"
			)
		}) {
			return Err(invalid());
		}
		let limit = limit(params, METHOD)?;
		let schema = schema(params, METHOD)?.unwrap_or_else(|| default_schema.to_owned());
		if match driver {
			mysql::DRIVER => !mysql_schema(&schema),
			_ => schema.len() > 63 || schema.contains('\0'),
		} {
			return Err(invalid());
		}
		let kinds = if params.get("kinds") == Some(&json!(["schema"])) {
			if params.contains_key("schema") {
				return Err(invalid());
			}
			vec!["schema"]
		} else {
			kinds(params)?
		};
		let filter = filter(params)?.to_owned();
		let scope = json!([
			params.get("sessionId"),
			params.get("sessionGeneration"),
			schema,
			kinds,
			filter
		]);
		let (after_kind, after_name) = match params.get("cursor") {
			None | Some(Value::Null) => (String::new(), String::new()),
			Some(Value::String(raw)) if raw.len() <= 2048 => {
				let (saved, kind, name): (Value, String, String) =
					serde_json::from_str(raw).map_err(|_| invalid())?;
				if saved != scope
					|| !kinds.contains(&kind.as_str())
					|| name.is_empty()
					|| name.contains('\0')
				{
					return Err(invalid());
				}
				(kind, name)
			}
			_ => return Err(invalid()),
		};
		Ok(Self {
			scope,
			schema,
			kinds,
			limit,
			filter,
			after_kind,
			after_name,
		})
	}

	pub(crate) fn cursor(&self, kind: &str, name: &str) -> String {
		json!([self.scope, kind, name]).to_string()
	}
}
