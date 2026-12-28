/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { hasKey } from '../../../base/common/types.js';
import { INyalaTransactionCommitParams, INyalaWriteBeginParams, NYALA_ERROR_KINDS } from '../common/nyalaRuntimeContract.generated.js';
import { NyalaRuntimeCommand } from '../common/nyalaRuntimeIpc.js';
import { NyalaRuntimeError } from '../common/nyalaRuntimeProtocol.js';
import { connectionTarget, INyalaConnectionTarget, INyalaSessionRef } from '../common/nyalaRuntimeRequest.js';

type Environment = INyalaWriteBeginParams['environment'];

export type ConfirmNyalaWrite = (windowId: number, target: INyalaConnectionTarget, environment: Environment, action: 'begin' | 'commit') => Promise<boolean>;

interface ISession {
	readonly target: INyalaConnectionTarget;
	writer?: { readonly ownerId: string; readonly transactionId: string; readonly environment: Environment };
}

/** Deny unknown targets, production names and fields that can spoof the native prompt. */
function permitted(target: INyalaConnectionTarget): boolean {
	const fields = target.driver === 'sqlite' ? [target.path] : [target.host, target.database, target.user];
	return fields.every(field => field.length <= 4096 && !/prod|生产|[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/iu.test(field.normalize('NFKC')));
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
				if (this.prompting) {
					deny();
				}
				this.prompting = true;
				try {
					const approved = await confirm(windowId, session.target, environment, begin ? 'begin' : 'commit').catch(() => false);
					if (!approved) {
						deny();
					}
				} finally {
					this.prompting = false;
				}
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
	check(): void;
	accepted(transactionId: string): void;
	release(): void;
}
