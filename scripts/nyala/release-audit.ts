/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Offline join of two pnpm audit reports with the inventory of one specific desktop artifact.
// Missing package manifests do not exclude a copy bundled into another JavaScript file.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { sha256 } from './windows-package.ts';

interface Report {
	metadata: { vulnerabilities: Record<string, number> };
	advisories: Record<string, {
		module_name: string;
		severity: string;
		github_advisory_id?: string;
		findings: { version: string; paths: string[] }[];
	}>;
}

function findings(report: Report) {
	const counts = Object.values(report.metadata.vulnerabilities);
	assert(counts.length && counts.every(n => Number.isSafeInteger(n) && n >= 0), 'Invalid audit counts');
	const entries = Object.entries(report.advisories);
	assert(entries.length === counts.reduce((sum, n) => sum + n, 0), 'Audit report incomplete');
	return entries.flatMap(([id, advisory]) => {
		assert(advisory.module_name && advisory.severity && advisory.findings.length, 'Missing advisory details');
		return advisory.findings.map(({ version, paths }) => {
			assert(version && paths.length, 'Missing finding details');
			const name = advisory.module_name;
			const owners = Array.from(new Set(paths.map(path => path.split('>')[0]))).sort();
			return { id, name, version, owners, severity: advisory.severity, ghsa: advisory.github_advisory_id };
		});
	});
}

export function classifyFindings(items: { origin: string; name: string; version: string }[], extensionFolders: string[], all: Report, production: Report) {
	const installed = new Set(items.filter(item => item.origin === 'npm').map(item => item.name + '@' + item.version));
	const owners = new Set(['.', ...extensionFolders.map(name => 'extensions__' + name)]);
	const key = (item: { id: string; name: string; version: string }) => item.id + '/' + item.name + '@' + item.version;
	const prod = new Map(findings(production).map(row => [key(row), row]));
	const result = findings(all).map(row => {
		const match = prod.get(key(row));
		prod.delete(key(row));
		const scope = installed.has(row.name + '@' + row.version) ? 'manifest'
			: !match ? 'development'
				: match.owners.some(owner => owners.has(owner)) ? 'bundle-review' : 'workspace';
		return { ...row, productionOwners: match?.owners ?? [], scope };
	});
	assert(prod.size === 0, 'Production and full audit reports are inconsistent');
	return result;
}

if (import.meta.main) {
	const { values } = parseArgs({ options: { inventory: { type: 'string' }, all: { type: 'string' }, production: { type: 'string' } } });
	assert(values.inventory && values.all && values.production, 'Usage: release-audit.ts --inventory licenses.json --all all.json --production prod.json');
	const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
	const { commit, target, digests, items, extensionFolders } = read(values.inventory);
	const lock = sha256(join(import.meta.dirname, '../../pnpm-lock.yaml'));
	assert.equal(digests['pnpm-lock.yaml'], lock, 'Inventory does not match the workspace lock');
	const all: Report = read(values.all);
	const production: Report = read(values.production);
	const rows = classifyFindings(items, extensionFolders, all, production);
	const inputs = { lock, inventory: sha256(values.inventory), all: sha256(values.all), production: sha256(values.production) };
	console.log(JSON.stringify({ commit, target, inputs, all: all.metadata.vulnerabilities, production: production.metadata.vulnerabilities, rows }, undefined, 2));
}
