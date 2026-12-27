/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

//! The normal SQL service and the explicitly selected snapshot-only MCP transport never share a session.

mod mcp;

use std::io;
use std::process::ExitCode;

use nyala_runtime::server::serve;

fn main() -> ExitCode {
	let mut args = std::env::args_os().skip(1);
	if let Some(mode) = args.next() {
		if mode == "mcp" && args.next().as_deref() == Some("--snapshot".as_ref()) {
			if let (Some(path), None) = (args.next(), args.next()) {
				return match mcp::serve(path.into(), io::stdin().lock(), io::stdout().lock()) {
					Ok(()) => ExitCode::SUCCESS,
					Err(_) => ExitCode::FAILURE,
				};
			}
		}
		return ExitCode::from(2);
	}

	// `serve` reads on a thread of its own, so it takes the `Send` handle, not a lock.
	let status = serve(io::stdin(), io::stdout().lock(), io::stderr());
	ExitCode::from(status.code())
}
