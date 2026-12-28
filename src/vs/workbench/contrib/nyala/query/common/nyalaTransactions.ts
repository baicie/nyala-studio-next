/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Emitter } from '../../../../../base/common/event.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { hasKey } from '../../../../../base/common/types.js';
import { localize } from '../../../../../nls.js';
import { INyalaTransactionBeginResult, INyalaTransactionCommitResult, INyalaTransactionRollbackResult, INyalaWriteApplyParams, INyalaWriteApplyResult, INyalaWriteBeginParams, INyalaWriteSavepointParams, INyalaWriteSavepointResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaRuntimeCallResult, NyalaRuntimeCommand } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { isNyalaWriteNameAllowed } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeRequest.js';
import { INyalaConnectionHandle, INyalaConnectionService, INyalaRuntimeBridge } from '../../connections/common/nyalaConnectionService.js';
import type { INyalaQueryBinding, NyalaQueryContext } from './nyalaQueryContext.js';
import { holdsMutex, INyalaExecutionRecord, isTerminalState } from './nyalaQueryExecution.js';

export type NyalaWriteEnvironment = INyalaWriteBeginParams['environment'];
type Change = Pick<INyalaWriteApplyParams, 'statements'> | { readonly savepoint: INyalaWriteSavepointParams['action'] };

interface IWriteState {
	readonly environment: NyalaWriteEnvironment;
	readonly affectedRows: number;
	readonly savepointRows?: number;
}

export interface INyalaTransaction {
	readonly write?: IWriteState;
	readonly binding: INyalaQueryBinding;
	readonly ownerId: string;
	readonly queryId: string;
	readonly tabName: string;
	readonly state: 'beginning' | 'active' | 'writing' | 'rollback-only' | 'committing' | 'rolling-back';
	readonly transactionId?: string;
}

export interface INyalaTransactionIssue {
	readonly state: 'unknown' | 'lost';
	readonly message: string;
}

type TransactionResult = INyalaTransactionBeginResult | INyalaTransactionCommitResult | INyalaTransactionRollbackResult | INyalaWriteApplyResult | INyalaWriteSavepointResult;

function sameSession(a: INyalaConnectionHandle, b: INyalaConnectionHandle): boolean {
	return a.profileId === b.profileId && a.sessionId === b.sessionId && a.sessionGeneration === b.sessionGeneration && a.runtimeGeneration === b.runtimeGeneration;
}

function pinned(tx: INyalaTransaction): string {
	return localize('nyala.tx.pinned', "Finish the transaction in {0} on {1} before continuing.", tx.tabName, tx.binding.profileName);
}

/**
 * One window, one live session per profile. Reserve the session before sending BEGIN.
 * A new immutable record supersedes each request, so a late answer can never decide the
 * outcome of a new transaction, even when the same document or profile reopens.
 */
export class NyalaTransactions extends Disposable {
	private readonly live = new Map<string, INyalaTransaction>();
	private readonly notices = this._register(new Emitter<string>());
	readonly onDidNotify = this.notices.event;
	private readonly reservations = this._register(new Emitter<void>());
	readonly onDidReserve = this.reservations.event;
	private readonly pending = new Set<Promise<string | undefined>>();
	private readonly closingProfiles = new Set<string>();
	private stopping = false;

	constructor(
		private readonly connections: INyalaConnectionService,
		private readonly bridge: INyalaRuntimeBridge,
		private readonly contexts: ReadonlyMap<string, NyalaQueryContext>,
	) {
		super();
		this._register(connections.onDidChangeRuntime(() => this.reconcile()));
		this._register(connections.onDidChangeConnections(() => this.reconcile()));
		if (connections.onWillAccessSession) {
			this._register(connections.onWillAccessSession(event => {
				const tx = this.live.get(event.profileId);
				if (tx) {
					event.veto();
					if (event.action !== 'metadata') {
						this.notices.fire(pinned(tx));
					}
				}
			}));
		}
	}

	get(handle: INyalaConnectionHandle): INyalaTransaction | undefined {
		const tx = this.live.get(handle.profileId);
		return tx && sameSession(tx.binding, handle) ? tx : undefined;
	}

	get controlPending(): boolean {
		return this.pending.size > 0;
	}

	canRestore(handle: INyalaConnectionHandle): boolean {
		return !this.get(handle) && !this.closingProfiles.has(handle.profileId);
	}

	switchBlocked(context: NyalaQueryContext): string | undefined {
		if (context.transactionIssue?.state === 'unknown') {
			return context.transactionIssue.message;
		}
		const tx = context.transaction;
		return tx && tx.ownerId === context.ownerId ? pinned(tx) : undefined;
	}

	private current(handle: INyalaConnectionHandle): boolean {
		const runtime = this.connections.runtimeState;
		return runtime.status === 'ready' && runtime.generation === handle.runtimeGeneration &&
			this.connections.connections.some(row => row.status === 'connected' && row.handle && sameSession(handle, row.handle));
	}

	private owner(tx: INyalaTransaction): NyalaQueryContext | undefined {
		const owner = this.contexts.get(tx.queryId);
		return owner?.ownerId === tx.ownerId && owner.binding === tx.binding ? owner : undefined;
	}

	private publish(tx: INyalaTransaction, next: INyalaTransaction | undefined, issue?: INyalaTransactionIssue): void {
		const { profileId } = tx.binding;
		if (next) {
			this.live.set(profileId, next);
		} else {
			this.live.delete(profileId);
		}
		for (const context of this.contexts.values()) {
			if (context.binding && sameSession(context.binding, tx.binding)) {
				context.setTransaction(next, context.ownerId === tx.ownerId ? issue : undefined);
			}
		}
	}

	private reconcile(): void {
		for (const tx of this.live.values()) {
			if (!this.current(tx.binding) || !this.connections.runtimeState.supportsTransactions) {
				this.lose(tx);
			}
		}
	}

	private lose(tx: INyalaTransaction): void {
		if (this.get(tx.binding) !== tx) {
			return;
		}
		const { tabName, binding } = tx;
		const unknown = tx.state === 'committing' || tx.state === 'rolling-back';
		const message = tx.state === 'committing'
			? localize('nyala.tx.commitUnknown', "Commit outcome unknown for {0} on {1}. Do not retry. Verify the outcome, then use Nyala: Acknowledge Transaction Outcome and reconnect.", tabName, binding.profileName)
			: tx.state === 'rolling-back'
				? localize('nyala.tx.rollbackUnknown', "Rollback outcome unknown for {0} on {1}. Do not retry. Verify the outcome, then use Nyala: Acknowledge Transaction Outcome and reconnect.", tabName, binding.profileName)
				: localize('nyala.tx.lost', "Transaction lost for {0} on {1}. Reconnect, then use Nyala: Change Query Connection. The transaction cannot be resumed.", tabName, binding.profileName);
		this.publish(tx, undefined, { state: unknown ? 'unknown' : 'lost', message });
		if (this.current(binding)) {
			this.connections.reportConnectionLoss?.(binding, 'transaction');
		}
		for (const context of this.contexts.values()) {
			if (context.binding && sameSession(context.binding, binding)) {
				context.unbind('connection-closed');
			}
		}
		this.notices.fire(message);
	}

	/** Profile labels may change while a session stays connected. Always allow rollback. */
	private writeRestriction(binding: INyalaQueryBinding): string | undefined {
		const profile = this.connections.connections.find(row => row.handle && sameSession(binding, row.handle))?.profile;
		// The main process and driver independently check the actual connection target.
		if (!this.connections.runtimeState.supportsWrites || !profile || ![binding.profileName, profile.displayName, profile.group ?? ''].every(isNyalaWriteNameAllowed)) {
			return localize('nyala.write.protected', "Writes are unavailable on this connection. Production profiles are protected.");
		}
		return undefined;
	}

	run(context: NyalaQueryContext, action: 'begin' | 'commit' | 'rollback', tabName: string, executions: readonly INyalaExecutionRecord[], environment?: NyalaWriteEnvironment): Promise<string | undefined> {
		const binding = context.binding;
		const runtime = this.connections.runtimeState;
		if (this.stopping || !binding || !this.current(binding) || this.contexts.get(context.queryId) !== context || !runtime.supportsTransactions || !context.readOnly) {
			return Promise.resolve(context.transactionIssue?.message ?? localize('nyala.tx.unsupported', "Choose a read-only connection with transaction support first."));
		}
		const tx = this.get(binding);
		if (tx && (tx.ownerId !== context.ownerId || action === 'begin')) {
			return Promise.resolve(pinned(tx));
		}
		if (executions.some(record => sameSession(binding, record.snapshot) && holdsMutex(record))) {
			return Promise.resolve(localize('nyala.tx.running', "Wait for the running query on this connection to finish."));
		}
		if (environment || (action === 'commit' && tx?.write)) {
			const restriction = this.writeRestriction(binding);
			if (restriction) {
				return Promise.resolve(restriction);
			}
		}
		if (!tx && action === 'begin') {
			const write = environment ? { environment, affectedRows: 0 } : undefined;
			return this.send({ binding, write, queryId: context.queryId, ownerId: context.ownerId, tabName, state: 'beginning' });
		}
		if (!tx || this.owner(tx) !== context || !tx.transactionId || (tx.state !== 'active' && !(tx.state === 'rollback-only' && action === 'rollback'))) {
			return Promise.resolve(localize('nyala.tx.unavailable', "This transaction action is unavailable. Check the transaction status in the query tab."));
		}
		return this.send({ ...tx, state: action === 'commit' ? 'committing' : 'rolling-back' });
	}

	change(context: NyalaQueryContext, change: Change): Promise<string | undefined> {
		const tx = context.transaction;
		if (this.stopping || !tx?.write || !tx.transactionId || tx.state !== 'active' || this.owner(tx) !== context
			|| this.get(tx.binding) !== tx || !this.current(tx.binding) || !this.connections.runtimeState.supportsWrites) {
			return Promise.resolve(localize('nyala.write.required', "Use Nyala: Begin Write Transaction in a connected query tab first."));
		}
		const restriction = this.writeRestriction(tx.binding);
		if (restriction) {
			return Promise.resolve(restriction);
		}
		if (hasKey(change, { savepoint: true }) && (change.savepoint === 'create') !== (tx.write.savepointRows === undefined)) {
			return Promise.resolve(localize('nyala.write.savepointInvalid', "Create one savepoint at a time. Release it before creating another."));
		}
		return this.send({ ...tx, state: 'writing' }, change);
	}

	private send(tx: INyalaTransaction, change?: Change): Promise<string | undefined> {
		this.publish(tx, tx);
		if (tx.state === 'beginning') {
			this.reservations.fire();
		}
		const operation = this.request(tx, change);
		this.pending.add(operation);
		return operation.finally(() => this.pending.delete(operation));
	}

	private async request(tx: INyalaTransaction, change?: Change): Promise<string | undefined> {
		const { sessionId, sessionGeneration, runtimeGeneration } = tx.binding;
		const begin = tx.state === 'beginning';
		const commit = tx.state === 'committing';
		const command = change
			? hasKey(change, { statements: true }) ? NyalaRuntimeCommand.WriteApply : NyalaRuntimeCommand.WriteSavepoint
			: begin ? tx.write ? NyalaRuntimeCommand.WriteBegin : NyalaRuntimeCommand.TransactionBegin
				: commit ? NyalaRuntimeCommand.TransactionCommit : NyalaRuntimeCommand.TransactionRollback;
		let answer: INyalaRuntimeCallResult<TransactionResult>;
		try {
			answer = await this.bridge.call<TransactionResult>(command, {
				runtimeGeneration, sessionId, sessionGeneration, ownerId: tx.ownerId,
				...(begin ? {} : { transactionId: tx.transactionId }),
				...(begin && tx.write ? { environment: tx.write.environment } : {}),
				...(tx.write && (begin || commit) ? { confirmed: true } : {}),
				...(change && (hasKey(change, { statements: true }) ? { statements: change.statements } : { action: change.savepoint })),
			});
		} catch {
			this.lose(tx);
			return;
		}
		if (this.get(tx.binding) !== tx) {
			return;
		}
		if (answer.runtimeGeneration !== runtimeGeneration || !this.current(tx.binding)) {
			this.lose(tx);
			return;
		}
		if (!answer.ok) {
			const kind = answer.error.data.kind;
			if (tx.write && (begin || commit) && answer.sent === false && kind === 'PERMISSION_DENIED') {
				if (commit && (this.stopping || !this.owner(tx))) {
					return this.send({ ...tx, state: 'rolling-back' });
				}
				this.publish(tx, begin ? undefined : { ...tx, state: 'active' });
				return localize('nyala.write.denied', "Write permission was denied or cancelled. No changes were committed.");
			}
			if (change && answer.answered && (!this.owner(tx) || this.stopping)) {
				return this.send({ ...tx, state: 'rolling-back' });
			}
			if (tx.write && tx.state === 'rolling-back') {
				// A failed rollback must never trigger a second attempt during owner disposal.
				this.lose(tx);
				return;
			}
			if ((answer.sent !== false && !answer.answered) || ['UNKNOWN_COMMIT_STATUS', 'NETWORK_UNREACHABLE', 'RUNTIME_LOST', 'INVALID_SESSION', 'INTERNAL'].includes(kind) || (!begin && (!this.owner(tx) || this.stopping))) {
				this.lose(tx);
				return;
			}
			this.publish(tx, begin ? undefined : { ...tx, state: 'rollback-only' });
			if (change) {
				return kind === 'WRITE_CONFLICT'
					? localize('nyala.write.conflict', "The original row no longer matches. Reload the data before editing again.")
					: localize('nyala.write.failed', "Write failed ({0}). Check the statement and the transaction status.", kind);
			}
			if (begin && tx.binding.driver === 'sqlite' && kind === 'INVALID_PARAMS' && answer.error.data.safeDetail?.includes('cursor')) {
				return localize('nyala.tx.cursor', "Finish reading the SQLite result or use Stop Reading before beginning a transaction.");
			}
			return begin
				? localize('nyala.tx.beginFailed', "Could not begin the transaction ({0}).", kind)
				: localize('nyala.tx.finishFailed', "The transaction could not finish ({0}). Use Nyala: Rollback Transaction.", kind);
		}
		const result = answer.result;
		if (change && tx.write) {
			const next = this.afterChange(tx.write, change, result);
			if (!next || result.transactionId !== tx.transactionId) {
				this.lose(tx);
			} else if (!this.owner(tx) || this.stopping) {
				return this.send({ ...tx, state: 'rolling-back' });
			} else {
				this.publish(tx, { ...tx, write: next, state: 'active' });
			}
			return;
		}
		if (!hasKey(result, { state: true }) || !result.transactionId || result.state !== (begin ? 'active' : commit ? 'committed' : 'rolledBack') || (!begin && result.transactionId !== tx.transactionId)) {
			this.lose(tx);
			return;
		}
		if (begin) {
			const active: INyalaTransaction = { ...tx, transactionId: result.transactionId, state: 'active' };
			if (!this.owner(tx) || this.stopping) {
				return this.send({ ...active, state: 'rolling-back' });
			}
			this.publish(tx, active);
		} else {
			this.publish(tx, undefined);
		}
		return;
	}

	private afterChange(write: IWriteState, change: Change, result: TransactionResult): IWriteState | undefined {
		if (hasKey(change, { statements: true })) {
			if (!hasKey(result, { affectedRows: true }) || !Number.isSafeInteger(result.affectedRows) || result.affectedRows < 0
				|| result.affectedRows > 10000 || result.statementCount !== change.statements.length) {
				return undefined;
			}
			return { ...write, affectedRows: write.affectedRows + result.affectedRows };
		}
		if (!hasKey(result, { active: true }) || result.active !== (change.savepoint !== 'release')) {
			return undefined;
		}
		return change.savepoint === 'rollback'
			? { ...write, affectedRows: write.savepointRows! }
			: { ...write, savepointRows: result.active ? write.affectedRows : undefined };
	}

	/** A failed statement can leave a driver transaction aborted. Only rollback is safe. */
	onExecution(record: INyalaExecutionRecord): void {
		const { snapshot } = record;
		if (!snapshot.transactionId || !isTerminalState(record.state) || record.state === 'completed') {
			return;
		}
		const tx = this.get(snapshot);
		if (!tx || tx.state !== 'active' || snapshot.queryId !== tx.queryId || snapshot.transactionId !== tx.transactionId) {
			return;
		}
		if (record.state === 'unknown' || ['NETWORK_UNREACHABLE', 'INVALID_SESSION', 'RUNTIME_LOST'].includes(record.error?.data.kind ?? '')) {
			this.lose(tx);
		} else if (!record.notSent) {
			this.publish(tx, { ...tx, state: 'rollback-only' });
		}
	}

	/** The document, shared by all split editors, releases its context only once. */
	release(context: NyalaQueryContext): void {
		const tx = context.transaction;
		if (tx?.ownerId === context.ownerId && (tx.state === 'active' || tx.state === 'rollback-only')) {
			void this.send({ ...tx, state: 'rolling-back' });
		}
	}

	async shutdown(): Promise<void> {
		this.stopping = true;
		for (const tx of [...this.live.values()]) {
			this.closingProfiles.add(tx.binding.profileId);
			if (tx.state === 'active' || tx.state === 'rollback-only') {
				void this.send({ ...tx, state: 'rolling-back' });
			}
		}
		await Promise.all(this.pending);
	}
}
