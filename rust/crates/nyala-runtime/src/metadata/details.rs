/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! Shared bounds and output rules for the three drivers. Keep defaults, comments and
//! definitions out of ordinary completion requests and out of error diagnostics.

use crate::error::{ErrorKind, RpcError};
use serde_json::{json, Map, Value};

pub(crate) const MAX_NAME: usize = 8192;
pub(crate) const MAX_TEXT: usize = 262144;
const MAX_ITEMS: usize = 1024;
const MAX_CATALOG_BYTES: usize = 2 * 1024 * 1024;

pub(crate) fn too_large() -> RpcError {
	RpcError::with_detail(
		ErrorKind::ResourceLimit,
		"metadata exceeds the catalog budget",
	)
}

pub(crate) fn bounded(text: &str, max: usize) -> Result<&str, RpcError> {
	if text.len() > max {
		return Err(too_large());
	}
	Ok(text)
}

#[derive(Default)]
pub(crate) struct Budget(usize);

impl Budget {
	/// Account for string escaping, not just the native database size.
	pub(crate) fn add(&mut self, value: &Value) -> Result<(), RpcError> {
		self.0 += serde_json::to_vec(value)
			.map_err(|_| RpcError::new(ErrorKind::Internal))?
			.len();
		if self.0 > MAX_CATALOG_BYTES {
			return Err(too_large());
		}
		Ok(())
	}
}

pub(crate) struct Description {
	detailed: bool,
	budget: Budget,
	pub(crate) columns: Vec<Value>,
	details: Map<String, Value>,
	constraints: Vec<Value>,
	indexes: Vec<Value>,
}

impl Description {
	pub(crate) fn new(detailed: bool) -> Self {
		Self {
			detailed,
			budget: Budget::default(),
			columns: Vec::new(),
			details: Map::new(),
			constraints: Vec::new(),
			indexes: Vec::new(),
		}
	}

	pub(crate) fn column(&mut self, value: Value) -> Result<(), RpcError> {
		if self.columns.len() >= 4096 {
			return Err(too_large());
		}
		self.budget.add(&value)?;
		self.columns.push(value);
		Ok(())
	}

	pub(crate) fn constraint(
		&mut self,
		name: &str,
		kind: &str,
		definition: &str,
	) -> Result<(), RpcError> {
		if self.constraints.len() >= MAX_ITEMS {
			return Err(too_large());
		}
		let entry = json!({"name":bounded(name,MAX_NAME)?, "kind":kind, "definition":bounded(definition,MAX_TEXT)?});
		self.budget.add(&entry)?;
		self.constraints.push(entry);
		Ok(())
	}

	pub(crate) fn index(
		&mut self,
		name: &str,
		unique: bool,
		definition: &str,
	) -> Result<(), RpcError> {
		if self.indexes.len() >= MAX_ITEMS {
			return Err(too_large());
		}
		let entry = json!({"name":bounded(name,MAX_NAME)?, "unique":unique, "definition":bounded(definition,MAX_TEXT)?});
		self.budget.add(&entry)?;
		self.indexes.push(entry);
		Ok(())
	}

	pub(crate) fn ddl(&mut self, source: &str, sql: &str) -> Result<(), RpcError> {
		if !sql.is_empty() {
			self.details
				.insert("ddl".into(), json!(bounded(sql, MAX_TEXT)?));
			self.details.insert("ddlSource".into(), json!(source));
		}
		Ok(())
	}

	pub(crate) fn comment(&mut self, text: &str) -> Result<(), RpcError> {
		if !text.is_empty() {
			self.details
				.insert("comment".into(), json!(bounded(text, MAX_NAME)?));
		}
		Ok(())
	}

	pub(crate) fn statistics(&mut self, count: Option<u64>, estimated: bool, bytes: Option<u64>) {
		if let Some(count) = count {
			self.details
				.insert("rowCount".into(), json!(count.to_string()));
			self.details.insert("estimated".into(), json!(estimated));
		}
		if let Some(bytes) = bytes {
			self.details
				.insert("sizeBytes".into(), json!(bytes.to_string()));
		}
	}

	pub(crate) fn finish(mut self) -> Result<Value, RpcError> {
		let mut result = Map::new();
		result.insert("columns".into(), Value::Array(self.columns));
		if self.detailed {
			self.details
				.insert("constraints".into(), Value::Array(self.constraints));
			self.details
				.insert("indexes".into(), Value::Array(self.indexes));
			result.insert("details".into(), Value::Object(self.details));
		}
		let value = Value::Object(result);
		Budget::default().add(&value)?;
		Ok(value)
	}
}
