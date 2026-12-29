/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { hasKey } from '../../../base/common/types.js';
import { INyalaSchemaChangeParams, INyalaSchemaChangeResult, INyalaTransactionCommitParams, INyalaWriteBeginParams, NYALA_ERROR_KINDS } from '../common/nyalaRuntimeContract.generated.js';
import { NyalaRuntimeCommand } from '../common/nyalaRuntimeIpc.js';
import { NyalaRuntimeError } from '../common/nyalaRuntimeProtocol.js';
import { connectionTarget, INyalaConnectionTarget, INyalaSessionRef, isNyalaWriteNameAllowed } from '../common/nyalaRuntimeRequest.js';

type Environment = INyalaWriteBeginParams['environment'];

export type ConfirmNyalaWrite = (windowId: number, target: INyalaConnectionTarget, environment: Environment, action: 'begin' | 'commit' | 'schema', schema?: INyalaSchemaChangeResult) => Promise<boolean>;

interface ISession {
	readonly target: INyalaConnectionTarget;
	writer?: { readonly ownerId: string; readonly transactionId: string; readonly environment: Environment };
}

/** Deny unknown targets, production names and fields that can spoof the native prompt. */
function permitted(target: INyalaConnectionTarget): boolean {
	const fields = target.driver === 'sqlite' ? [target.path] : [target.host, target.database, target.user];
	return fields.every(isNyalaWriteNameAllowed);
}

function deny(): never {
	const { code, kind, retryable } = NYALA_ERROR_KINDS.PERMISSION_DENIED;
	throw new NyalaRuntimeError({ code, message: 'Write access was not authorized', data: { kind, retryable } });
}

function key({ sessionId, sessionGeneration }: INyalaSessionRef): string {
	return `${sessionId}:${sessionGeneration}`;
}

/**
 * One guard per ready process generation. Only successful opens supply targets. Neither the
 * password nor any renderer-provided description is retained. Rust separately verifies
 * ownership, the physical target and whether the transaction supports writing.
 */
export class NyalaWriteGuard {

	private readonly sessions = new Map<string, ISession>();
	private readonly busy = new Set<ISession>();
	private prompting = false;

	opened(result: INyalaSessionRef, params: object): void {
		this.sessions.set(key(result), { target: connectionTarget(params) });
	}

	closed(params: INyalaSessionRef): void {
		this.sessions.delete(key(params));
	}

	/**
	 * Keep the original target reserved across the trusted preview, native prompt and
	 * dispatch. DDL neither borrows a DML grant nor leaves one behind. Closing a
	 * connection, cancelling a pending dialog or reloading the window invalidates it.
	 */
	async acquireSchema(params: INyalaSchemaChangeParams, preview: (request: INyalaSchemaChangeParams) => Promise<INyalaSchemaChangeResult>,
		confirm: ConfirmNyalaWrite, windowId: number, valid: () => boolean): Promise<INyalaWriteLease> {
		const id = key(params);
		const session = this.sessions.get(id);
		if (!session || session.writer || this.busy.has(session) || !valid() || !permitted(session.target) || !isNyalaWriteNameAllowed(params.schema)) {
			deny();
		}
		const target = session.target;
		if ((target.driver === 'sqlite' && params.schema !== 'main') || (target.driver === 'mysql' && params.schema !== target.database)) {
			deny();
		}
		const check = () => {
			if (!valid() || this.sessions.get(id) !== session) {
				deny();
			}
		};
		const implicitCommit = target.driver === 'mysql';
		this.busy.add(session);
		try {
			if (params.mode === 'apply') {
				const { confirmed, expectedSql, environment, ...operation } = params;
				if (!confirmed || !expectedSql || !environment) {
					deny();
				}
				await this.ask(async () => {
					const result = await preview({ ...operation, mode: 'preview' });
					check();
					if (result.state !== 'preview' || result.sql !== expectedSql || result.implicitCommit !== implicitCommit) {
						deny();
					}
					return confirm(windowId, target, environment, 'schema', result).catch(() => false);
				});
			}
			return { check, implicitCommit, release: () => this.busy.delete(session) };
		} catch (error) {
			this.busy.delete(session);
			throw error;
		}
	}

	private async ask(prompt: () => Promise<boolean>): Promise<void> {
		if (this.prompting) {
			deny();
		}
		this.prompting = true;
		try {
			// Preserve a trusted preview failure. Only the native dialog maps rejection to denial.
			if (!await prompt()) {
				deny();
			}
		} finally {
			this.prompting = false;
		}
	}

	/** Hold the session across the dialog AND dispatch. A concurrent apply cannot race commit. */
	async acquire(command: string, params: INyalaWriteBeginParams | INyalaTransactionCommitParams, confirm: ConfirmNyalaWrite, windowId: number, valid: () => boolean): Promise<INyalaWriteLease | undefined> {
		const id = key(params);
		const session = this.sessions.get(id);
		const writer = session?.writer;
		if (!writer && (command === NyalaRuntimeCommand.TransactionRollback || (command === NyalaRuntimeCommand.TransactionCommit && !params.confirmed))) {
			return undefined; // Read-only transactions have no write authorization.
		}
		if (!session || this.busy.has(session) || !valid()) {
			deny();
		}
		const begin = command === NyalaRuntimeCommand.WriteBegin;
		const commit = command === NyalaRuntimeCommand.TransactionCommit;
		let environment: Environment;
		if (begin) {
			if (writer || !permitted(session.target) || !hasKey(params, { environment: true })) {
				deny();
			}
			environment = params.environment;
		} else {
			if (!writer || writer.ownerId !== params.ownerId || !hasKey(params, { transactionId: true })
				|| writer.transactionId !== params.transactionId || (commit && !params.confirmed)) {
				deny();
			}
			environment = writer.environment;
		}
		this.busy.add(session);
		try {
			if (begin || commit) {
				await this.ask(() => confirm(windowId, session.target, environment, begin ? 'begin' : 'commit').catch(() => false));
			}
			return {
				check: () => {
					if (!valid() || this.sessions.get(id) !== session) {
						deny();
					}
				},
				accepted: transactionId => {
					if (begin) {
						session.writer = { ownerId: params.ownerId, transactionId, environment };
					} else if (commit || command === NyalaRuntimeCommand.TransactionRollback) {
						session.writer = undefined;
					}
				},
				release: () => this.busy.delete(session),
			};
		} catch (error) {
			this.busy.delete(session);
			throw error;
		}
	}
}

export interface INyalaWriteLease {
	readonly implicitCommit?: boolean;
	check(): void;
	/** Only transaction commands retain or release an owner after acknowledgement. */
	accepted?(transactionId: string): void;
	release(): void;
}
