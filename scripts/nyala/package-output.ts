/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// The upstream gulp task recursively deletes the shared VSCode-<platform>-<arch>
// directory. Check names without following links, including dangling junctions.
export function checkPackageOutput(path: string): void {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) {
		return;
	}
	assert(stat.isDirectory(), 'Unsafe build directory: ' + path);
	for (const entry of readdirSync(path)) {
		const name = entry.toLowerCase();
		assert(name !== 'data' && !name.endsWith('-portable-data'), 'Refusing to delete portable data: ' + join(path, entry));
	}
}

if (import.meta.main) {
	assert(process.argv.length === 3 && process.argv[2], 'Expected the desktop package output directory.');
	checkPackageOutput(process.argv[2]);
}
