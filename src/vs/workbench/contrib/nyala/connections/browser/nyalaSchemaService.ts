/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { CancellationError } from '../../../../../base/common/errors.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { equals } from '../../../../../base/common/objects.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { localize } from '../../../../../nls.js';
import { INyalaSchemaChangeParams, INyalaSchemaChangeResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaRuntimeCallResult, NyalaRuntimeCommand } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { isNyalaWriteNameAllowed, schemaChangeParams } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeRequest.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { holdsMutex } from '../../query/common/nyalaQueryExecution.js';
import { INyalaQueryExecutionService } from '../../query/common/nyalaQueryExecutionService.js';
import { INyalaWriteService } from '../../query/common/nyalaWrites.js';
import { sameSession } from '../common/nyalaCatalog.js';
import { INyalaCatalog, INyalaConnectionHandle, INyalaConnectionService, INyalaRuntimeBridge } from '../common/nyalaConnectionService.js';
import { INyalaSchemaPreview, INyalaSchemaService, INyalaSchemaTarget, NyalaSchemaChange, NyalaSchemaOutcome } from '../common/nyalaSchemaService.js';
import { NyalaObjectInput } from './nyalaObjectEditor.js';

interface IReviewedSchema {
	readonly catalog: INyalaCatalog;
	readonly handle: INyalaConnectionHandle;
	readonly params: INyalaSchemaChangeParams;
}

function outdated(): Error {
	return new Error(localize('nyala.schema.stale', "The connection, catalog or draft changed. Reopen the designer and review the SQL again."));
}

function request(target: INyalaSchemaTarget, change: NyalaSchemaChange, ownerId: string): INyalaSchemaChangeParams {
	const { sessionId, sessionGeneration } = target.handle;
	try {
		// Return an owned copy of validated fields. No renderer-supplied SQL is executed.
		return schemaChangeParams({ ...change, mode: 'preview', sessionId, sessionGeneration, ownerId });
	} catch {
		throw new Error(localize('nyala.schema.invalid', "Check the names, column definitions and key lists. Use distinct identifiers of up to 63 UTF-8 bytes."));
	}
}

/** A preview belongs to one live session and catalog snapshot. It grants no write permission. */
export class NyalaSchemaService extends Disposable implements INyalaSchemaService {
	declare readonly _serviceBrand: undefined;
	private readonly reviewed = new WeakMap<INyalaSchemaPreview, IReviewedSchema>();
	private readonly expired = new WeakSet<INyalaCatalog>();
	private readonly pending = new Set<string>();

	constructor(
		@INyalaConnectionService private readonly connections: INyalaConnectionService,
		@INyalaRuntimeBridge private readonly bridge: INyalaRuntimeBridge,
		@INyalaQueryContextService private readonly contexts: INyalaQueryContextService,
		@INyalaQueryExecutionService private readonly queries: INyalaQueryExecutionService,
		@INyalaWriteService private readonly writes: INyalaWriteService,
		@IEditorService private readonly editors: IEditorService,
		@ILifecycleService lifecycle: ILifecycleService,
	) {
		super();
		this._register(lifecycle.onBeforeShutdown(event => {
			if (this.pending.size) {
				event.veto(true, 'veto.nyalaSchemaChange');
			}
		}));
		if (connections.onWillAccessSession) {
			this._register(connections.onWillAccessSession(event => {
				if (this.pending.has(event.profileId)) {
					event.veto();
				}
			}));
		}
	}

	private check(target: INyalaSchemaTarget, change: NyalaSchemaChange): INyalaCatalog {
		const { handle, driver } = target;
		const row = this.connections.connections.find(candidate => sameSession(handle, candidate.handle));
		const runtime = this.connections.runtimeState;
		const catalog = this.connections.catalog(handle.profileId);
		if (this._store.isDisposed || !catalog || this.expired.has(catalog) || row?.status !== 'connected' || row.profile.target.driver !== driver ||
			runtime.status !== 'ready' || runtime.generation !== handle.runtimeGeneration || !runtime.supportsSchemaChanges ||
			(driver === 'sqlite' && change.schema !== 'main') || (row.profile.target.driver === 'mysql' && change.schema !== row.profile.target.database)) {
			throw outdated();
		}
		if (![target.profileName, row.profile.displayName, row.profile.group ?? '', change.schema].every(isNyalaWriteNameAllowed)) {
			throw new Error(localize('nyala.schema.production', "Schema changes are disabled for protected connections and schemas."));
		}
		if (this.pending.has(handle.profileId) || !this.contexts.transactions.canRestore(handle) ||
			this.queries.executions.some(record => sameSession(handle, record.snapshot) && holdsMutex(record)) ||
			this.editors.editors.some(input => input instanceof NyalaObjectInput && input.edits?.draft && sameSession(handle, input.location.handle))) {
			throw new Error(localize('nyala.schema.busy', "Finish the query, transaction or table edit on this connection before changing the schema."));
		}
		return catalog;
	}

	async preview(target: INyalaSchemaTarget, change: NyalaSchemaChange, token: CancellationToken): Promise<INyalaSchemaPreview> {
		if (token.isCancellationRequested) {
			throw new CancellationError();
		}
		const params = request(target, change, 'ddl_' + generateUuid().replaceAll('-', ''));
		const catalog = this.check(target, params);
		const handle = { ...target.handle };
		const answer = await this.bridge.call<INyalaSchemaChangeResult>(NyalaRuntimeCommand.SchemaChange, { ...params, runtimeGeneration: handle.runtimeGeneration }, token);
		if (token.isCancellationRequested) {
			throw new CancellationError();
		}
		if (answer.runtimeGeneration !== handle.runtimeGeneration || !sameSession(handle, target.handle) || this.check(target, params) !== catalog) {
			throw outdated();
		}
		if (!answer.ok) {
			throw new Error(localize('nyala.schema.previewRejected', "Cannot preview this change ({0}). Check the selected database and its supported operations.", answer.error.data.kind));
		}
		const { sql, destructive, implicitCommit, state } = answer.result;
		if (state !== 'preview' || !sql || implicitCommit !== (target.driver === 'mysql')) {
			throw outdated();
		}
		const preview = Object.freeze({ sql, destructive, implicitCommit });
		this.reviewed.set(preview, { params, catalog, handle });
		return preview;
	}

	async apply(target: INyalaSchemaTarget, change: NyalaSchemaChange, preview: INyalaSchemaPreview, token: CancellationToken): Promise<NyalaSchemaOutcome> {
		const plan = this.reviewed.get(preview);
		if (!plan) {
			throw outdated();
		}
		const checkPlan = () => {
			if (this.reviewed.get(preview) !== plan || !sameSession(plan.handle, target.handle) ||
				!equals(request(target, change, plan.params.ownerId), plan.params) || this.check(target, plan.params) !== plan.catalog) {
				throw outdated();
			}
		};
		checkPlan();
		const environment = token.isCancellationRequested ? undefined : await this.writes.chooseEnvironment(token);
		if (!environment || token.isCancellationRequested) {
			return 'cancelled';
		}
		checkPlan();
		const { profileId, runtimeGeneration } = plan.handle;
		this.reviewed.delete(preview);
		this.pending.add(profileId);
		let answer: INyalaRuntimeCallResult<INyalaSchemaChangeResult>;
		try {
			answer = await this.bridge.call<INyalaSchemaChangeResult>(NyalaRuntimeCommand.SchemaChange, {
				...plan.params, runtimeGeneration, mode: 'apply', environment, confirmed: true, expectedSql: preview.sql
			}, token);
		} catch {
			return this.unknown(plan);
		} finally {
			this.pending.delete(profileId);
		}
		if (!answer.ok && answer.sent === false && answer.error.data.kind === 'PERMISSION_DENIED') {
			return 'cancelled';
		}
		if (answer.runtimeGeneration !== runtimeGeneration) {
			return this.unknown(plan);
		}
		if (!answer.ok) {
			const kind = answer.error.data.kind;
			if (answer.sent !== false && (!answer.answered || ['UNKNOWN_COMMIT_STATUS', 'NETWORK_UNREACHABLE', 'RUNTIME_LOST', 'INVALID_SESSION', 'INTERNAL'].includes(kind))) {
				return this.unknown(plan);
			}
			throw new Error(localize('nyala.schema.applyRejected', "Schema change rejected ({0}). Check permissions and dependencies, then refresh and review the definition again.", kind));
		}
		if (answer.result.state !== 'applied' || answer.result.sql !== preview.sql ||
			answer.result.destructive !== preview.destructive || answer.result.implicitCommit !== preview.implicitCommit) {
			return this.unknown(plan);
		}
		// Retire every preview made against the old catalog before the first refresh await.
		// If refresh fails, a manual refresh is required before another review.
		this.expired.add(plan.catalog);
		try {
			if (this.connections.connections.some(row => sameSession(plan.handle, row.handle))) {
				await this.connections.refresh(profileId);
				const catalog = this.connections.catalog(profileId);
				if (catalog && catalog !== plan.catalog && this.connections.connections.some(row => sameSession(plan.handle, row.handle))) {
					return 'applied';
				}
			}
		} catch {
			// Do not offer a retry for an already acknowledged DDL statement.
		}
		return 'refreshFailed';
	}

	private unknown({ handle, catalog }: IReviewedSchema): NyalaSchemaOutcome {
		this.expired.add(catalog);
		this.connections.reportConnectionLoss?.(handle, 'transaction');
		return 'unknown';
	}
}
