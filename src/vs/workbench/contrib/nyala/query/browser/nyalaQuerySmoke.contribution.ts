/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Smoke-test-only observation for the native SQLite path. This contribution is inert unless the
// workbench was started with `--enable-smoke-test-driver`. It never executes SQL itself: commands
// still go through the normal editor action and execution service. The native smoke uses the
// exposed read-only snapshot to prove which statement was sent. Results are verified through the visible table.

import { Disposable } from '../../../../../base/common/lifecycle.js';
import { IWorkbenchEnvironmentService } from '../../../../services/environment/common/environmentService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../../common/contributions.js';
import { INyalaConnectionService } from '../../connections/common/nyalaConnectionService.js';
import { INyalaQueryContextService } from '../common/nyalaQueryContext.js';
import { INyalaQueryExecutionService } from '../common/nyalaQueryExecutionService.js';
import { NyalaQueryEditorInput } from '../common/nyalaQueryEditorInput.js';

interface INyalaSmokeExecution {
	readonly requestId: string;
	readonly queryId: string;
	readonly executionId: string | undefined;
	readonly state: string;
	readonly sequence: number;
	readonly resultIds: readonly string[];
	readonly sql: string;
	readonly mode: string;
	readonly profileId: string;
	readonly profileName: string;
	readonly error?: string;
	readonly notSent?: boolean;
	readonly metadataUnavailable?: string;
	readonly resultLimitReached?: boolean;
}

interface INyalaSmokeContext {
	readonly queryId: string;
	readonly title: string;
	readonly profileId: string | undefined;
	readonly connectionName: string | undefined;
	readonly canExecute: boolean;
	readonly transactionState: string;
	readonly transactionId?: string;
}

interface INyalaSmokeConnection {
	readonly profileId: string;
	readonly displayName: string;
	readonly path: string;
	readonly status: string;
	readonly tables: readonly string[];
}

interface INyalaSmokeAPI {
	executions(): INyalaSmokeExecution[];
	execution(queryId: string): INyalaSmokeExecution | undefined;
	connections(): INyalaSmokeConnection[];
	contexts(): INyalaSmokeContext[];
}

interface INyalaSmokeHost {
	nyalaSmoke?: INyalaSmokeAPI;
}

class NyalaQuerySmokeContribution extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.nyalaQuerySmoke';

	constructor(
		@IWorkbenchEnvironmentService environmentService: IWorkbenchEnvironmentService,
		@IEditorService editorService: IEditorService,
		@INyalaQueryExecutionService executionService: INyalaQueryExecutionService,
		@INyalaQueryContextService contextService: INyalaQueryContextService,
		@INyalaConnectionService connectionService: INyalaConnectionService,
	) {
		super();
		if (!environmentService.enableSmokeTestDriver) {
			return;
		}

		const api: INyalaSmokeAPI = {
			executions: () => executionService.executions.map(executionSnapshot),
			execution: queryId => {
				const record = executionService.getExecution(queryId);
				return record ? executionSnapshot(record) : undefined;
			},
			connections: () => connectionService.connections.map(state => ({
				profileId: state.profile.profileId,
				displayName: state.profile.displayName,
				path: state.profile.target.driver === 'sqlite' ? state.profile.target.path : '',
				status: state.status,
				tables: connectionService.catalog(state.profile.profileId)?.tables ?? [],
			})),
			contexts: () => editorService.editors
				.filter((editor): editor is NyalaQueryEditorInput => editor instanceof NyalaQueryEditorInput)
				.map(input => {
					const context = input.getContext();
					return {
						queryId: input.queryId,
						title: input.getTitle(),
						profileId: context.binding?.profileId,
						connectionName: context.binding?.profileName,
						canExecute: context.canExecute(contextService.runtimeState),
						transactionState: context.transactionState,
						transactionId: context.transaction?.ownerId === context.ownerId ? context.transaction.transactionId : undefined,
					};
				}),
		};

		const host = globalThis as unknown as INyalaSmokeHost;
		host.nyalaSmoke = api;
		this._register({
			dispose: () => {
				if (host.nyalaSmoke === api) {
					delete host.nyalaSmoke;
				}
			}
		});
	}
}

function executionSnapshot(record: ReturnType<INyalaQueryExecutionService['getExecution']>): INyalaSmokeExecution {
	if (!record) {
		throw new Error('an execution snapshot requires a record');
	}
	return {
		requestId: record.requestId,
		queryId: record.snapshot.queryId,
		executionId: record.executionId,
		state: record.state,
		sequence: record.sequence,
		resultIds: [...record.resultIds],
		sql: record.snapshot.sql,
		mode: record.snapshot.mode,
		profileId: record.snapshot.profileId,
		profileName: record.snapshot.profileName,
		error: record.error?.data.safeDetail ?? record.error?.message,
		notSent: record.notSent,
		metadataUnavailable: record.metadataUnavailable,
		resultLimitReached: record.resultLimitReached,
	};
}

registerWorkbenchContribution2(NyalaQuerySmokeContribution.ID, NyalaQuerySmokeContribution, WorkbenchPhase.AfterRestored);
