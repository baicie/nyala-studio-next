/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Registers the renderer implementation of `INyalaConnectionService` (N-201). The service is
// instantiated lazily, on the first view that asks for it, and lives as long as the window.

import { Event } from '../../../../../base/common/event.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { IContextKeyService, RawContextKey } from '../../../../../platform/contextkey/common/contextkey.js';
import { InstantiationType, registerSingleton } from '../../../../../platform/instantiation/common/extensions.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { ISecretStorageService } from '../../../../../platform/secrets/common/secrets.js';
import { IStorageService } from '../../../../../platform/storage/common/storage.js';
import { IExtensionService } from '../../../../services/extensions/common/extensions.js';
import { INyalaConnectionService, INyalaRuntimeBridge, NyalaConnectionService, supportsDriver } from '../common/nyalaConnectionService.js';
import { NyalaRuntimeBridge } from './nyalaRuntimeBridge.js';

export const NYALA_POSTGRESQL_AVAILABLE = new RawContextKey<boolean>('nyala.postgresqlAvailable', false);
export const NYALA_MYSQL_AVAILABLE = new RawContextKey<boolean>('nyala.mysqlAvailable', false);

export class BrowserNyalaConnectionService extends NyalaConnectionService {
	constructor(
		@INyalaRuntimeBridge bridge: INyalaRuntimeBridge,
		@ILogService logService: ILogService,
		@IStorageService storageService: IStorageService,
		@ISecretStorageService secrets: ISecretStorageService,
		@IExtensionService extensions: IExtensionService,
		@IContextKeyService contextKeys: IContextKeyService,
	) {
		super(bridge, logService, storageService, secrets, extensions);
		for (const [driver, key] of [['postgresql', NYALA_POSTGRESQL_AVAILABLE], ['mysql', NYALA_MYSQL_AVAILABLE]] as const) {
			const available = key.bindTo(contextKeys);
			this._register(toDisposable(() => available.reset()));
			const update = () => available.set(supportsDriver(this, driver));
			this._register(Event.any(this.onDidChangeRuntime, extensions.onDidRegisterExtensions)(update));
			this._register(extensions.onDidChangeExtensions(() => {
				const wasAvailable = available.get();
				update();
				// Only a connector that was enabled can retire its own sessions. A
				// registration event during startup must not cancel pending restores.
				if (wasAvailable && !available.get()) {
					for (const row of this.connections) {
						if (row.profile.target.driver === driver && (row.handle || row.status === 'connecting')) {
							void this.disconnect(row.profile.profileId, true);
						}
					}
				}
			}));
		}
		// The profiles this window saved earlier come back; their sessions do not.
		void this.restoreProfiles();
		// The palette must be usable even when the Connections view starts hidden.
		void this.refreshRuntime().catch(() => logService.warn('Nyala: the runtime capabilities are unavailable.'));
	}
}

registerSingleton(INyalaRuntimeBridge, NyalaRuntimeBridge, InstantiationType.Delayed);
registerSingleton(INyalaConnectionService, BrowserNyalaConnectionService, InstantiationType.Delayed);
