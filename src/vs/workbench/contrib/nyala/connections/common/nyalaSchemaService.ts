/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { INyalaSchemaChangeParams, INyalaSchemaChangeResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaConnectionHandle, INyalaConnectionProfile } from './nyalaConnectionService.js';

export const NYALA_OPEN_SCHEMA = 'nyala.schema.open';

export type NyalaSchemaChange = Omit<INyalaSchemaChangeParams, 'sessionId' | 'sessionGeneration' | 'ownerId' | 'mode' | 'expectedSql' | 'confirmed' | 'environment'>;
export type INyalaSchemaPreview = Pick<INyalaSchemaChangeResult, 'sql' | 'destructive' | 'implicitCommit'>;
export type NyalaSchemaOutcome = 'applied' | 'cancelled' | 'unknown' | 'refreshFailed';

export interface INyalaSchemaTarget {
	readonly handle: INyalaConnectionHandle;
	readonly driver: INyalaConnectionProfile['target']['driver'];
	readonly profileName: string;
	readonly schema: string;
	readonly table?: string;
	readonly kind?: 'table' | 'view';
	readonly column?: string;
	readonly name?: string;
	readonly operation?: NyalaSchemaChange['operation'];
}

export const INyalaSchemaService = createDecorator<INyalaSchemaService>('nyalaSchemaService');
export interface INyalaSchemaService {
	readonly _serviceBrand: undefined;
	preview(target: INyalaSchemaTarget, change: NyalaSchemaChange, token: CancellationToken): Promise<INyalaSchemaPreview>;
	apply(target: INyalaSchemaTarget, change: NyalaSchemaChange, preview: INyalaSchemaPreview, token: CancellationToken): Promise<NyalaSchemaOutcome>;
}
