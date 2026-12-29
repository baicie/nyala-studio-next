/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Sequencer } from '../../../base/common/async.js';
import { toErrorMessage } from '../../../base/common/errorMessage.js';
import { Disposable } from '../../../base/common/lifecycle.js';
import { join } from '../../../base/common/path.js';
import { localize } from '../../../nls.js';
import { IDialogMainService } from '../../dialogs/electron-main/dialogMainService.js';
import { IEnvironmentMainService } from '../../environment/electron-main/environmentMainService.js';
import { ILifecycleMainService } from '../../lifecycle/electron-main/lifecycleMainService.js';
import { ILogger } from '../../log/common/log.js';
import { ILoggerMainService } from '../../log/electron-main/loggerService.js';
import { IProductService } from '../../product/common/productService.js';
import { LoadReason } from '../../window/electron-main/window.js';
import { IWindowsMainService } from '../../windows/electron-main/windows.js';
import { INyalaRuntimeSupervisors, NyalaRuntimeChannel } from '../node/nyalaRuntimeChannel.js';
import { NYALA_RUNTIME_FEATURES, NYALA_RUNTIME_LOG_ID } from '../common/nyalaRuntimeIpc.js';
import { createNyalaRuntimeEnvironment, findNyalaRuntimeExecutable, getBundledNyalaRuntimePath, INyalaRuntimeLaunch, stageNyalaRuntimeExecutable } from '../node/nyalaRuntimeProcess.js';
import { NyalaRuntimeSupervisor, NyalaRuntimeWindowSupervisors } from '../node/nyalaRuntimeSupervisor.js';

/**
 * Gives every workbench window its own `nyala-runtime` process (`docs/adr/0004-runtime-supervisor.md`).
 *
 * - First load of a window: launch generation 1 and complete `runtime.hello` / `runtime.health`.
 * - Reload, or a load into another workspace: replace the process with a new generation.
 * - Window closed or destroyed: stop the process (stdin closed, killed after a timeout).
 * - Application shutdown: join the shutdown until every process is gone.
 *
 * It is not owned by `CodeApplication`, which disposes itself as soon as `onWillShutdown` fires and
 * would kill the processes before they can exit in order. It disposes itself once its shutdown join
 * has settled.
 */
export class NyalaRuntimeMainHandler extends Disposable implements INyalaRuntimeSupervisors {

	private readonly logger: ILogger;
	private readonly supervisors: NyalaRuntimeWindowSupervisors;
	/** Staging copies the executable and removes copies of older builds; windows take turns. */
	private readonly staging = new Sequencer();

	constructor(
		@ILifecycleMainService lifecycleMainService: ILifecycleMainService,
		@IWindowsMainService private readonly windowsMainService: IWindowsMainService,
		@IDialogMainService private readonly dialogMainService: IDialogMainService,
		@IEnvironmentMainService private readonly environmentMainService: IEnvironmentMainService,
		@IProductService private readonly productService: IProductService,
		@ILoggerMainService loggerService: ILoggerMainService,
	) {
		super();

		this.logger = this._register(loggerService.createLogger(NYALA_RUNTIME_LOG_ID, { name: localize('nyalaRuntimeLog', "Nyala Runtime") }));
		this.supervisors = this._register(new NyalaRuntimeWindowSupervisors(windowId => this.createSupervisor(windowId), this.logger));

		this._register(lifecycleMainService.onWillLoadWindow(e => {
			this.supervisors.windowWillLoad(e.window.id, e.reason === LoadReason.RELOAD ? 'window-reload' : 'window-load');
		}));
		this._register(lifecycleMainService.onBeforeCloseWindow(window => this.supervisors.windowDidClose(window.id)));
		this._register(windowsMainService.onDidDestroyWindow(window => this.supervisors.windowDidClose(window.id)));
		this._register(lifecycleMainService.onWillShutdown(e => {
			e.join('nyalaRuntime', this.supervisors.shutdown().finally(() => this.dispose()));
		}));
	}

	/** The supervisor of `windowId`, for the renderer bridge. */
	get(windowId: number): NyalaRuntimeSupervisor | undefined {
		return this.supervisors.get(windowId);
	}

	/** The channel the renderer talks to (`nyalaRuntimeChannel.ts`). */
	createChannel(): NyalaRuntimeChannel {
		return NyalaRuntimeChannel.withLogger(this, this.logger, async (windowId, target, environment, action, schema) => {
			const window = this.windowsMainService.getWindowById(windowId)?.win;
			if (!window || window.isDestroyed()) {
				return false;
			}
			const database = target.driver === 'sqlite' ? target.path : localize('nyalaWriteNetworkTarget', "Server {0}:{1}\nDatabase {2}\nUser {3}", target.host, target.port, target.database, target.user);
			const label = environment === 'test' ? localize('nyalaWriteTest', "Test") : localize('nyalaWriteDevelopment', "Development");
			if (action === 'schema') {
				if (!schema || schema.state !== 'preview') {
					return false;
				}
				const risk = schema.destructive
					? localize('nyalaSchemaDestructive', "This change can remove data or break dependent objects. Verify your backup before continuing.")
					: localize('nyalaSchemaDurable', "This change takes effect immediately. You cannot undo it with Rollback.");
				const notice = schema.implicitCommit
					? localize('nyalaSchemaImplicit', "MySQL commits DDL implicitly. If the connection drops, inspect the database before trying again.")
					: localize('nyalaSchemaAtomic', "If the commit result is unknown, inspect the database before trying again.");
				// The dialog service selects the first action as the default on all supported
				// systems. Keep that action harmless even if the checkbox is already ticked.
				const { response, checkboxChecked } = await this.dialogMainService.showMessageBox({
					type: 'warning',
					message: localize('nyalaSchemaConfirm', "Apply this schema change now?"),
					detail: localize('nyalaSchemaDetails', "{0} · {1}\n{2}\n\n{3}\n{4}\n\n{5}", label, target.driver, database, risk, notice, schema.sql),
					checkboxLabel: localize('nyalaSchemaCheck', "I verified the non-production target and reviewed the SQL."),
					checkboxChecked: false,
					buttons: [
						localize('nyalaSchemaReview', "Review Again"),
						localize('nyalaSchemaApply', "Apply Schema Change"),
						localize('nyalaWriteCancel', "Cancel")
					],
					cancelId: 2,
				}, window);
				return response === 1 && checkboxChecked && !window.isDestroyed();
			}
			const commit = action === 'commit';
			// The platform may reorder buttons or change the default action. Pressing Enter
			// alone must never grant write access or commit a transaction.
			const { response, checkboxChecked } = await this.dialogMainService.showMessageBox({
				type: 'warning',
				message: commit
					? localize('nyalaWriteCommit', "Commit all changes in this transaction? You cannot undo this with Rollback.")
					: localize('nyalaWriteBegin', "Allow changes to this database for one transaction?"),
				detail: localize('nyalaWriteDetails', "{0} · {1}\n{2}", label, target.driver, database),
				checkboxLabel: localize('nyalaWriteCheck', "I verified that this is a non-production database."),
				checkboxChecked: false,
				buttons: [
					commit ? localize('nyalaWriteCommitButton', "Commit Changes") : localize('nyalaWriteAllowButton', "Allow Writes"),
					localize('nyalaWriteCancel', "Cancel")
				],
				cancelId: 1,
			}, window);
			return response === 0 && checkboxChecked && !window.isDestroyed();
		});
	}

	private createSupervisor(windowId: number): NyalaRuntimeSupervisor {
		return new NyalaRuntimeSupervisor({
			label: `window ${windowId}`,
			clientBuild: this.productService.version,
			// The handshake happens once per process, so this lists everything the renderer bridge
			// may call; a method whose feature was not negotiated is refused by the runtime.
			supportedFeatures: NYALA_RUNTIME_FEATURES,
			resolveLaunch: () => this.resolveLaunch(),
		}, this.logger);
	}

	private async resolveLaunch(): Promise<INyalaRuntimeLaunch | undefined> {
		const { appRoot, isBuilt } = this.environmentMainService;
		const found = await findNyalaRuntimeExecutable(appRoot, isBuilt, process.env, process.platform);
		if (!found) {
			return undefined;
		}
		// Packaged apps run the embedded binary in place, including with an inherited VSCODE_DEV.
		if (isBuilt || found === getBundledNyalaRuntimePath(appRoot, process.platform)) {
			return { executable: found, args: [], env: createNyalaRuntimeEnvironment(process.env) };
		}
		// Run a copy, so that `cargo build` can replace the original while windows are open.
		const executable = await this.staging.queue(async () => {
			try {
				return await stageNyalaRuntimeExecutable(found, join(this.environmentMainService.userDataPath, 'nyala-runtime-staging'));
			} catch (error) {
				this.logger.warn(`could not copy ${found} to the staging folder (${toErrorMessage(error)}); running it in place, which blocks rebuilding it on Windows`);
				return found;
			}
		});
		return { executable, args: [], env: createNyalaRuntimeEnvironment(process.env) };
	}
}
