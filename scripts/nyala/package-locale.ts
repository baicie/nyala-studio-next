/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/


// Preserve the indices assigned by the desktop bundler. The original English
// catalog and all third-party messages remain untouched.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const directory = process.argv[2];
const keys: [string, string[]][] = JSON.parse(readFileSync(join(directory, 'nls.keys.json'), 'utf8'));
const messages: string[] = JSON.parse(readFileSync(join(directory, 'nls.messages.json'), 'utf8'));
const translations: Record<string, string> = JSON.parse(readFileSync('nyala/locales/zh-cn.json', 'utf8'));
const missing = new Set<string>();
let index = 0;
let translated = 0;
for (const [moduleId, ids] of keys) {
	if (!moduleId.startsWith('vs/workbench/contrib/nyala/') && !moduleId.startsWith('vs/platform/nyalaRuntime/')) {
		index += ids.length;
		continue;
	}
	for (const id of ids) {
		const original = messages[index];
		const value = translations[original];
		if (typeof value === 'string' && value.trim()) {
			assert.deepEqual(value.match(/\{\d+\}/g)?.sort(), original.match(/\{\d+\}/g)?.sort(), 'Placeholder mismatch in ' + moduleId + '/' + id);
			messages[index] = value;
			translated++;
		} else {
			missing.add(original);
		}
		index++;
	}
}
assert.equal(index, messages.length, 'Desktop localization metadata differs from the packaged messages');
assert(translated > 0, 'No Nyala messages in desktop catalog');
assert.equal(missing.size, 0, 'Missing Nyala translations: ' + JSON.stringify([...missing]));
writeFileSync(join(directory, 'nls.nyala.zh-cn.json'), JSON.stringify(messages), { flag: 'wx' });
console.log('Nyala zh-cn:', translated, 'messages verified');
