/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { localize } from '../../../../../nls.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { INyalaWriteApplyParamsStatementsItem } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { INyalaCatalog, INyalaConnectionHandle, INyalaConnectionService } from '../../connections/common/nyalaConnectionService.js';
import { INyalaQueryContextService, NyalaQueryContext } from './nyalaQueryContext.js';
import { INyalaQueryExecutionService } from './nyalaQueryExecutionService.js';
import { NyalaWriteEnvironment } from './nyalaTransactions.js';

export type INyalaWriteStatement = INyalaWriteApplyParamsStatementsItem;
export const INyalaWriteService = createDecorator<INyalaWriteService>('nyalaWriteService');

type GridOutcome = 'committed' | 'cancelled' | 'unknown';

export interface INyalaWriteService {
	readonly _serviceBrand: undefined;
	chooseEnvironment(token?: CancellationToken): Promise<NyalaWriteEnvironment | undefined>;
	applyGrid(binding: INyalaConnectionHandle, statements: readonly INyalaWriteStatement[], token: CancellationToken, catalog?: INyalaCatalog): Promise<GridOutcome>;
}

/** The environment is chosen afresh, never inferred from the last grant or saved in a profile. */
export class NyalaWriteService implements INyalaWriteService {
	declare readonly _serviceBrand: undefined;

	constructor(
		@INyalaConnectionService private readonly connections: INyalaConnectionService,
		@INyalaQueryContextService private readonly contexts: INyalaQueryContextService,
		@INyalaQueryExecutionService private readonly execution: INyalaQueryExecutionService,
		@IQuickInputService private readonly quickInput: IQuickInputService,
	) { }

	async chooseEnvironment(token: CancellationToken = CancellationToken.None): Promise<NyalaWriteEnvironment | undefined> {
		const choice = await this.quickInput.pick([
			{ label: localize('nyala.write.readOnly', "Stay read-only"), environment: undefined },
			{ label: localize('nyala.write.test', "Test"), environment: 'test' as const },
			{ label: localize('nyala.write.development', "Development"), environment: 'development' as const }
		], { placeHolder: localize('nyala.write.environment', "Confirm the database environment. Production writes are blocked.") }, token);
		return choice?.environment;
	}

	private checkCatalog(binding: INyalaConnectionHandle | undefined, catalog: INyalaCatalog | undefined): void {
		if (catalog && (!binding || catalog !== this.connections.catalog(binding.profileId))) {
			throw new Error(localize('nyala.import.stale', "The catalog changed. Discard the draft and import the file again."));
		}
	}

	async applyGrid(binding: INyalaConnectionHandle, statements: readonly INyalaWriteStatement[], token: CancellationToken, catalog?: INyalaCatalog): Promise<GridOutcome> {
		if (!statements.length || statements.length > 100 || statements.some(statement => !statement.expectOne)) {
			throw new Error(localize('nyala.write.gridInvalid', "Preview up to 100 changes with one expected row per statement."));
		}
		const batch = statements.map(({ sql, bindings }) => ({ sql, expectOne: true, ...(bindings ? { bindings: bindings.map(param => ({ ...param })) } : {}) }));
		if (token.isCancellationRequested) {
			return 'cancelled';
		}
		this.checkCatalog(binding, catalog);
		const environment = await this.chooseEnvironment(token);
		if (!environment || token.isCancellationRequested) {
			return 'cancelled';
		}
		this.checkCatalog(binding, catalog);
		const profile = this.connections.connections.find(row => row.profile.profileId === binding.profileId)?.profile;
		if (!profile) {
			throw new Error(localize('nyala.write.gridStale', "The connection changed. Reload the table before editing."));
		}
		// Adopt the original handle only. Reconnecting by profile could target a different server.
		const context = this.contexts.create();
		const tx = this.contexts.transactions;
		const tab = localize('nyala.write.grid', "Table changes");
		context.bind({ ...binding, driver: profile.target.driver, profileName: profile.displayName }, { readOnly: true });
		try {
			let result: GridOutcome | undefined;
			let problem: unknown;
			try {
				result = await this.submit(context, tab, environment, batch, token, catalog);
			} catch (error) {
				problem = error;
			}
			if (context.transaction?.ownerId === context.ownerId) {
				const error = await tx.run(context, 'rollback', tab, this.execution.executions);
				if (error || context.transactionIssue) {
					return 'unknown';
				}
			}
			if (!result) {
				throw problem;
			}
			return result;
		} finally {
			this.contexts.release(context.queryId);
		}
	}

	private async submit(context: NyalaQueryContext, tab: string, environment: NyalaWriteEnvironment, batch: readonly INyalaWriteStatement[], token: CancellationToken, catalog?: INyalaCatalog): Promise<GridOutcome> {
		const tx = this.contexts.transactions;
		const beginError = await tx.run(context, 'begin', tab, this.execution.executions, environment);
		if (beginError) {
			throw new Error(beginError);
		}
		if (token.isCancellationRequested) {
			return 'cancelled';
		}
		this.checkCatalog(context.binding, catalog);
		const applyError = await tx.change(context, { statements: batch });
		if (applyError) {
			throw new Error(applyError);
		}
		if (token.isCancellationRequested) {
			return 'cancelled';
		}
		if (context.transaction?.write?.affectedRows !== batch.length || context.transactionState !== 'active') {
			throw new Error(localize('nyala.write.gridRows', "The affected row count differs from the preview. Reload the table."));
		}
		this.checkCatalog(context.binding, catalog);
		// Once commit is sent, cancellation cannot establish whether the changes were persisted.
		const commitError = await tx.run(context, 'commit', tab, this.execution.executions);
		if (context.transactionIssue || !context.binding) {
			return 'unknown';
		}
		if (commitError) {
			throw new Error(commitError);
		}
		return context.transaction ? 'unknown' : 'committed';
	}
}
