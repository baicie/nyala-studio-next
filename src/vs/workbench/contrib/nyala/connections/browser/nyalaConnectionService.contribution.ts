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
import { INyalaConnectionService, INyalaRuntimeBridge, NyalaConnectionService } from '../common/nyalaConnectionService.js';
import { NyalaRuntimeBridge } from './nyalaRuntimeBridge.js';

export const NYALA_POSTGRESQL_AVAILABLE = new RawContextKey<boolean>('nyala.postgresqlAvailable', false);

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
		const available = NYALA_POSTGRESQL_AVAILABLE.bindTo(contextKeys);
		this._register(toDisposable(() => available.reset()));
		const update = () => available.set(this.canUsePostgreSQL);
		this._register(Event.any(this.onDidChangeRuntime, extensions.onDidRegisterExtensions)(update));
		this._register(extensions.onDidChangeExtensions(() => {
			const wasAvailable = available.get();
			update();
			// An unrelated extension registering during startup must not cancel a
			// restored PostgreSQL connection still waiting for registration.
			if (wasAvailable && !available.get()) {
				for (const row of this.connections) {
					if (row.profile.target.driver === 'postgresql' && (row.handle || row.status === 'connecting')) {
						void this.disconnect(row.profile.profileId);
					}
				}
			}
		}));
		// The profiles this window saved earlier come back; their sessions do not.
		void this.restoreProfiles();
		// The palette must be usable even when the Connections view starts hidden.
		void this.refreshRuntime().catch(() => logService.warn('Nyala: the runtime capabilities are unavailable.'));
	}
}

registerSingleton(INyalaRuntimeBridge, NyalaRuntimeBridge, InstantiationType.Delayed);
registerSingleton(INyalaConnectionService, BrowserNyalaConnectionService, InstantiationType.Delayed);
