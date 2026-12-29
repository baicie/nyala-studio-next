/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { INyalaQueryExecuteParamsBindingsItem } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';

/**
 * Quick input stays textual until a type is chosen. Keep integers in decimal
 * form across JSON instead of converting them through a JavaScript number.
 */
export function parseBinding(value: string): INyalaQueryExecuteParamsBindingsItem | undefined {
	const forceText = value.startsWith('text:');
	if (value.length > (forceText ? 4101 : 4096) || value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) {
		return undefined;
	}
	if (!forceText) {
		if (/^null$/i.test(value)) {
			return { type: 'null', value: '' };
		}
		if (/^(true|false)$/i.test(value)) {
			return { type: 'boolean', value: value.toLowerCase() };
		}
		if (/^-?(?:0|[1-9]\d*)$/.test(value)) {
			if (value.length > 20 || BigInt(value) < -9223372036854775808n || BigInt(value) > 9223372036854775807n) {
				return undefined;
			}
			return { type: 'integer', value };
		}
		if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(value)) {
			const real = Number(value);
			// A nonzero significand must not silently become zero in the bound double.
			const underflow = real === 0 && /[1-9]/.test(value.split(/[Ee]/, 1)[0]);
			return Number.isFinite(real) && !underflow ? { type: 'real', value } : undefined;
		}
	}
	const text = forceText ? value.slice(5) : value;
	return new TextEncoder().encode(text).length <= 4096 ? { type: 'text', value: text } : undefined;
}
