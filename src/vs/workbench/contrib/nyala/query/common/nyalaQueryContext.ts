/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The execution target of one query tab (N-202). A `NyalaQueryContext` belongs to exactly one
// query and records which connection that query was bound to, at the moment it was bound. It is
// never derived from "the active connection": two tabs, two contexts, and activating a tab only
// changes which context is in front of the user.
//
// The identity split is deliberate (ADR 0007):
//
//   queryId     EditorInput identity. Stable while the tab exists; the text model is keyed by it.
//   profileId   The connection the user picked. Not an identity of the query.
//   sessionId + sessionGeneration + runtimeGeneration
//               The runtime identity that was valid when the query was bound. Once the runtime
//               restarts, these values name a session that no longer exists, and the context is
//               unbound rather than silently pointed at a new one.

import { Emitter, Event } from '../../../../../base/common/event.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { INyalaRuntimeState } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { NyalaSqlDialect } from './nyalaSqlStatements.js';
import type { INyalaTransaction, INyalaTransactionIssue, NyalaTransactions } from './nyalaTransactions.js';

/**
 * The session one query tab is allowed to talk to. Captured when the user binds the tab; never
 * refreshed in place. A later session, even for the same profile, is a different binding.
 */
export interface INyalaQueryBinding {
	readonly driver?: NyalaSqlDialect;
	readonly profileId: string;
	/** The profile label at bind time, so the tab can explain itself without another lookup. */
	readonly profileName: string;
	readonly sessionId: string;
	readonly sessionGeneration: number;
	readonly runtimeGeneration: number;
}

/** Why a tab stopped being bound. Shown to the user; the tab never rebinds on its own. */
export type NyalaQueryUnboundReason = 'never-bound' | 'connection-closed' | 'runtime-restarted' | 'runtime-unavailable' | 'connection-failed';

/**
 * What the tab is doing about a connection right now.
 *
 *   idle      nothing is in progress; `binding` is the target or there is none.
 *   switching the user chose another connection and the old one is being retired; the tab has no
 *             execution target until the switch settles, so it cannot run against the connection
 *             the user just moved away from.
 *
 * A switch never goes back to `idle` holding the previous binding: it ends either bound to the new
 * profile or unbound with a reason (ADR 0007, section 3).
 */
export type NyalaQueryBindingState = 'idle' | 'switching';

export interface INyalaQueryBindingOptions {
	/** The profile's own read-only flag; a tab cannot widen what the connection allows. */
	readonly readOnly: boolean;
	/** Set by drivers that have a database concept. SQLite has none, so it stays undefined. */
	readonly defaultDatabase?: string;
	/** Set by drivers that have a schema concept. SQLite has none, so it stays undefined. */
	readonly defaultSchema?: string;
}

/**
 * One query's execution target. Mutable only through `bind`/`unbind`, and only by the service that
 * owns the tab lifecycle.
 */
export class NyalaQueryContext extends Disposable {

	private readonly _onDidChangeBinding = this._register(new Emitter<void>());
	/** Fires whenever the binding, or the reason it is absent, changes. */
	readonly onDidChangeBinding: Event<void> = this._onDidChangeBinding.event;

	private _binding: INyalaQueryBinding | undefined;
	private _reason: NyalaQueryUnboundReason = 'never-bound';
	private _state: NyalaQueryBindingState = 'idle';
	private _readOnly = true;
	private _defaultDatabase: string | undefined;
	private _defaultSchema: string | undefined;

	/** A fresh owner even if the same file or restored query id is opened again. Never persisted. */
	readonly ownerId = 'tab_' + generateUuid().replaceAll('-', '');
	private _transaction: INyalaTransaction | undefined;
	private _transactionIssue: INyalaTransactionIssue | undefined;

	get transaction(): INyalaTransaction | undefined {
		return this._transaction;
	}

	get transactionIssue(): INyalaTransactionIssue | undefined {
		return this._transactionIssue;
	}

	get transactionState(): INyalaTransaction['state'] | INyalaTransactionIssue['state'] | 'blocked' | 'idle' {
		if (this._transactionIssue) {
			return this._transactionIssue.state;
		}
		const tx = this._transaction;
		return !tx ? 'idle' : tx.ownerId === this.ownerId ? tx.state : 'blocked';
	}

	setTransaction(transaction: INyalaTransaction | undefined, issue?: INyalaTransactionIssue): void {
		this._transaction = transaction;
		this._transactionIssue = issue;
		this._onDidChangeBinding.fire();
	}

	acknowledgeTransaction(): void {
		if (this._transactionIssue?.state === 'unknown') {
			this.setTransaction(undefined);
		}
	}

	constructor(readonly queryId: string) {
		super();
	}

	get binding(): INyalaQueryBinding | undefined {
		return this._binding;
	}

	get profileId(): string | undefined {
		return this._binding?.profileId;
	}

	get sessionId(): string | undefined {
		return this._binding?.sessionId;
	}

	get sessionGeneration(): number | undefined {
		return this._binding?.sessionGeneration;
	}

	get runtimeGeneration(): number | undefined {
		return this._binding?.runtimeGeneration;
	}

	/** Whether the connection the tab was bound to is read-only. Safe default until bound. */
	get readOnly(): boolean {
		return this._readOnly;
	}

	get defaultDatabase(): string | undefined {
		return this._defaultDatabase;
	}

	get defaultSchema(): string | undefined {
		return this._defaultSchema;
	}

	get isBound(): boolean {
		return this._binding !== undefined;
	}

	/** Whether a connection switch is in progress; see `NyalaQueryBindingState`. */
	get bindingState(): NyalaQueryBindingState {
		return this._state;
	}

	/**
	 * The profile a switch is heading to. Only for the status line; never an execution target.
	 * `undefined` outside a switch.
	 */
	get switchingTo(): string | undefined {
		return this._state === 'switching' ? this._switchingTo : undefined;
	}

	private _switchingTo: string | undefined;

	/** Whether this context was released; a bind that arrives later must not use it. */
	get isDisposed(): boolean {
		return this._disposed;
	}

	private _disposed = false;

	override dispose(): void {
		this._disposed = true;
		super.dispose();
	}

	/** The reason the tab has no binding; `never-bound` until it once had one. */
	get unboundReason(): NyalaQueryUnboundReason {
		return this._reason;
	}

	bind(binding: INyalaQueryBinding, options: INyalaQueryBindingOptions, transaction?: INyalaTransaction): void {
		this._binding = binding;
		this._transaction = transaction;
		this._transactionIssue = undefined;
		this._state = 'idle';
		this._switchingTo = undefined;
		this._reason = 'never-bound';
		this._readOnly = options.readOnly;
		this._defaultDatabase = options.defaultDatabase;
		this._defaultSchema = options.defaultSchema;
		this._onDidChangeBinding.fire();
	}

	/**
	 * Starts an explicit switch to another profile: the tab gives up its current target *before*
	 * the new connection is opened, so the user cannot run SQL against the connection they just
	 * navigated away from. `failSwitch` ends the switch without a target.
	 */
	beginSwitch(profileName: string): void {
		this._binding = undefined;
		this._transaction = undefined;
		this._readOnly = true;
		this._defaultDatabase = undefined;
		this._defaultSchema = undefined;
		this._state = 'switching';
		this._switchingTo = profileName;
		this._onDidChangeBinding.fire();
	}

	/**
	 * Ends a switch that produced no target. The previous binding is deliberately **not** restored:
	 * the user asked for another connection, and reviving the old session behind that request would
	 * be the silent rebind this context exists to prevent (ADR 0007, section 3).
	 */
	failSwitch(reason: Exclude<NyalaQueryUnboundReason, 'never-bound'>): void {
		this._state = 'idle';
		this._switchingTo = undefined;
		// Re-binding the profile a tab already has leaves that binding in place; only a tab without
		// a target records why it has none.
		if (!this._binding) {
			this._reason = reason;
		}
		this._onDidChangeBinding.fire();
	}

	unbind(reason: Exclude<NyalaQueryUnboundReason, 'never-bound'>): void {
		// A pending switch keeps its own state; the tab is already without a target.
		const wasIdle = this._state === 'idle';
		if (!this._binding && wasIdle && this._reason === reason) {
			return;
		}
		this._binding = undefined;
		this._transaction = undefined;
		this._state = 'idle';
		this._switchingTo = undefined;
		this._reason = reason;
		this._readOnly = true;
		this._defaultDatabase = undefined;
		this._defaultSchema = undefined;
		this._onDidChangeBinding.fire();
	}

	/**
	 * Whether this binding still names something the runtime can answer for. A tab whose session
	 * belongs to an older runtime generation is not usable, even if nobody has told it yet.
	 */
	isBindingCurrent(runtime: INyalaRuntimeState): boolean {
		return this._state === 'idle'
			&& this._binding !== undefined
			&& runtime.status === 'ready'
			&& runtime.generation === this._binding.runtimeGeneration;
	}

	/**
	 * SQL can always be written; only a current binding may execute. This is the single predicate
	 * the UI and the future execute command share, so an unbound tab cannot fall back to another
	 * connection by accident.
	 */
	canExecute(runtime: INyalaRuntimeState): boolean {
		return !this.transaction?.write && this.isBindingCurrent(runtime) && (this.transactionState === 'idle' || this.transactionState === 'active');
	}
}

export interface INyalaQueryBindingFailure {
	readonly ok: false;
	readonly message: string;
}

export interface INyalaQueryBindingSuccess {
	readonly ok: true;
	readonly binding: INyalaQueryBinding;
}

export type INyalaQueryBindingResult = INyalaQueryBindingSuccess | INyalaQueryBindingFailure;

export const INyalaQueryContextService = createDecorator<INyalaQueryContextService>('nyalaQueryContextService');

export interface INyalaQueryContextService {
	readonly _serviceBrand: undefined;
	readonly transactions: NyalaTransactions;
	/** Fires with the query id when its tab is closed; the execution service abandons its runs. */
	readonly onDidRelease: Event<string>;

	/** The context of an existing query, if the tab is still alive. */
	get(queryId: string): NyalaQueryContext | undefined;

	/**
	 * Creates (or returns) the context for a query. A tab passes the id it will use; only a tab
	 * created without one gets a generated id.
	 */
	create(queryId?: string): NyalaQueryContext;

	/** Drops a closed tab's context. Idempotent. */
	release(queryId: string): void;

	/**
	 * Binds one tab to one profile. Connects the profile first when it has no session, adopts the
	 * session when it already has one, and never touches another tab's context.
	 * Workspace restoration may only adopt an existing session for an untouched tab.
	 */
	bind(context: NyalaQueryContext, profileId: string, source?: 'user' | 'restore'): Promise<INyalaQueryBindingResult>;

	/** The live runtime state, so a tab can decide whether it may execute. */
	readonly runtimeState: INyalaRuntimeState;
}
