/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, append, clearNode } from '../../../../../base/browser/dom.js';
import { localize } from '../../../../../nls.js';

function isNode(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Render only PostgreSQL's static estimates. Names and expressions are untrusted database text. */
export function renderExplainPlan(container: HTMLElement, json: string): void {
	clearNode(container);
	let budget = 1000;
	const addNode = (parent: HTMLElement, value: unknown, depth: number): boolean => {
		if (!isNode(value) || --budget < 0 || depth > 64 || typeof value['Node Type'] !== 'string') {
			return false;
		}
		const node = append(parent, $('details.nyala-plan-node'));
		node.toggleAttribute('open', depth < 4);
		const summary = append(node, $('summary'));
		const name = [value['Node Type'], value['Index Name'], value['Relation Name'], value.Alias !== value['Relation Name'] && value.Alias].filter(part => typeof part === 'string');
		append(summary, $('strong')).textContent = name.join(' · ');
		const startup = value['Startup Cost'];
		const total = value['Total Cost'];
		const rows = value['Plan Rows'];
		const width = value['Plan Width'];
		if (typeof startup === 'number' && typeof total === 'number' && typeof rows === 'number' && typeof width === 'number') {
			append(summary, $('span.nyala-plan-estimate')).textContent = localize('nyala.plan.estimates', 'Cost {0}…{1} · {2} rows · {3} B/row', startup, total, rows, width);
		}
		for (const [key, detail] of Object.entries(value)) {
			if (['Node Type', 'Index Name', 'Relation Name', 'Alias', 'Startup Cost', 'Total Cost', 'Plan Rows', 'Plan Width', 'Plans'].includes(key)) {
				continue;
			}
			if (typeof detail === 'string' || typeof detail === 'number' || detail === true || (Array.isArray(detail) && detail.every(item => typeof item === 'string'))) {
				append(node, $('div.nyala-plan-property')).textContent = key + ' = ' + (Array.isArray(detail) ? detail.join(', ') : String(detail));
			}
		}
		return value.Plans === undefined || (Array.isArray(value.Plans) && value.Plans.every(child => addNode(node, child, depth + 1)));
	};
	try {
		const root: unknown = JSON.parse(json);
		if (Array.isArray(root) && root.length === 1 && isNode(root[0]) && addNode(container, root[0].Plan, 0)) {
			return;
		}
	} catch {
		// Keep the original, bounded reply readable when its shape cannot be rendered.
	}
	clearNode(container);
	append(container, $('p')).textContent = localize('nyala.plan.raw', 'Cannot display this plan as a tree. Showing the original plan.');
	append(container, $('pre')).textContent = json;
}
