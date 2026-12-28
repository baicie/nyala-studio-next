/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../../nls.js';
import type { INyalaConnectionTarget } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeRequest.js';
import type { INyalaConnectionHandle } from './nyalaConnectionService.js';

export const NYALA_OPEN_DATABASE_OBJECT = 'nyala.openDatabaseObject';

export interface INyalaObjectLocation {
	readonly handle: INyalaConnectionHandle;
	readonly schema?: string;
	readonly name: string;
	readonly column?: string;
	readonly kind?: 'table' | 'view';
}

export interface INyalaFavorite {
	readonly schema?: string;
	readonly name: string;
	readonly kind: 'table' | 'view' | 'index';
}

export type NyalaProfileEdit =
	| { readonly kind: 'rename' | 'group' | 'duplicate'; readonly name: string }
	| { readonly kind: 'favorite'; readonly object: INyalaFavorite };

export interface INyalaProfilePreferences {
	readonly group?: string;
	readonly duplicate?: true;
	readonly favorites?: readonly INyalaFavorite[];
}

export function profileLabelError(value: string, allowEmpty = false): string | undefined {
	if ((!allowEmpty && !value.trim()) || /[\p{Cc}\p{Cs}]/u.test(value) || [...value].length > 128) {
		return localize('nyala.profile.labelError', "Use a name of up to 128 characters without control characters.");
	}
	return undefined;
}

export function sameFavorite(a: INyalaFavorite, b: INyalaFavorite): boolean {
	return a.name === b.name && a.schema === b.schema && a.kind === b.kind;
}

function identifier(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\0');
}

export function favoriteOf(value: unknown): INyalaFavorite | undefined {
	if (!value || typeof value !== 'object') {
		return undefined;
	}
	const { kind, name, schema }: Partial<Record<keyof INyalaFavorite, unknown>> = value;
	if ((kind !== 'table' && kind !== 'view' && kind !== 'index') || !identifier(name) || (schema !== undefined && !identifier(schema))) {
		return undefined;
	}
	return { kind, name, ...(schema !== undefined ? { schema } : {}) };
}

export const NYALA_FAVORITE_LIMIT = 200;

/** Only retain known, bounded fields. Never spread an object parsed from storage. */
export function profilePreferences(value: INyalaProfilePreferences): INyalaProfilePreferences {
	const favorites: INyalaFavorite[] = [];
	if (Array.isArray(value.favorites)) {
		for (const entry of value.favorites.slice(0, NYALA_FAVORITE_LIMIT)) {
			const item = favoriteOf(entry);
			if (item && !favorites.some(candidate => sameFavorite(item, candidate))) {
				favorites.push(item);
			}
		}
	}
	const group = typeof value.group === 'string' && !profileLabelError(value.group) ? value.group.trim() : undefined;
	return { ...(group ? { group } : {}), ...(value.duplicate === true ? { duplicate: true } : {}), ...(favorites.length ? { favorites } : {}) };
}

export function sameSession(handle: INyalaConnectionHandle, current: INyalaConnectionHandle | undefined): boolean {
	return !!current && handle.profileId === current.profileId && handle.sessionId === current.sessionId &&
		handle.sessionGeneration === current.sessionGeneration && handle.runtimeGeneration === current.runtimeGeneration;
}

export const NYALA_PREVIEW_PREFIX = 'nyala-preview:';

export function isNyalaPreviewQuery(queryId: string): boolean {
	return queryId.startsWith(NYALA_PREVIEW_PREFIX);
}

export function quoteIdentifier(identifier: string, driver: INyalaConnectionTarget['driver']): string {
	const delimiter = driver === 'mysql' ? '`' : '"';
	return delimiter + identifier.replaceAll(delimiter, delimiter + delimiter) + delimiter;
}

export function qualifiedName(name: string, schema: string | undefined, driver: INyalaConnectionTarget['driver']): string {
	return (schema === undefined ? '' : quoteIdentifier(schema, driver) + '.') + quoteIdentifier(name, driver);
}
