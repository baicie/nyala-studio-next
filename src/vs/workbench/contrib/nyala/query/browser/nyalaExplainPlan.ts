/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, append, clearNode } from '../../../../../base/browser/dom.js';
import { localize } from '../../../../../nls.js';
import { planBadge } from '../common/nyalaPlanAnalysis.js';

const maxOperators = 1000;

function renderOperator(summary: HTMLElement, position: number, title: string, value: Record<string, unknown>): void {
	append(summary, $('strong')).textContent = 'P' + position + ' · ' + title;
	const badge = planBadge(value);
	if (badge) {
		append(summary, $('strong.nyala-plan-estimate')).textContent = badge;
	}
}

function isNode(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

// MySQL JSON v1 names operators by property key. Arrays (e.g. nested_loop) contain
// ordered operands, while scalar arrays (e.g. used_columns) describe one operation.
function renderMySQLPlan(container: HTMLElement, root: unknown): boolean {
	let operators = maxOperators;
	let properties = 4000;
	const render = (parent: HTMLElement, key: string, value: unknown, depth: number): boolean => {
		if (!isNode(value) || --operators < 0 || depth > 64) {
			return false;
		}
		const node = append(parent, $('details.nyala-plan-node'));
		node.toggleAttribute('open', depth < 4 && key !== 'cost_info');
		const summary = append(node, $('summary'));
		const title = [key, value.table_name, value.access_type, value.key].filter(part => typeof part === 'string');
		renderOperator(summary, maxOperators - operators, title.join(' · '), value);

		const estimates: string[] = [];
		const cost = isNode(value.cost_info) ? value.cost_info.query_cost ?? value.cost_info.prefix_cost : undefined;
		if (typeof cost === 'string' || typeof cost === 'number') {
			estimates.push(localize('nyala.plan.mysql.cost', 'Cost {0}', cost));
		}
		if (typeof value.rows_examined_per_scan === 'number') {
			estimates.push(localize('nyala.plan.mysql.scan', '{0} rows/scan', value.rows_examined_per_scan));
		}
		if (typeof value.rows_produced_per_join === 'number') {
			estimates.push(localize('nyala.plan.mysql.join', '{0} rows/join', value.rows_produced_per_join));
		}
		if (estimates.length) {
			append(summary, $('span.nyala-plan-estimate')).textContent = estimates.join(' · ');
		}

		for (const [name, detail] of Object.entries(value)) {
			if (--properties < 0) {
				return false;
			}
			if (isNode(detail)) {
				if (!render(node, name, detail, depth + 1)) {
					return false;
				}
			} else if (Array.isArray(detail) && detail.some(item => typeof item === 'object' && item !== null)) {
				for (const [index, operand] of detail.entries()) {
					if (!render(node, name + ' #' + (index + 1), operand, depth + 1)) {
						return false;
					}
				}
			} else if (!['table_name', 'access_type', 'key', 'rows_examined_per_scan', 'rows_produced_per_join'].includes(name)) {
				append(node, $('div.nyala-plan-property')).textContent = name + ' = ' + (Array.isArray(detail) ? detail.join(', ') : String(detail));
			}
		}
		return true;
	};
	return isNode(root) && Object.keys(root).length > 0 && render(container, 'query_block', root, 0);
}

/** Render static estimates only. Names and expressions are untrusted database text. */
export function renderExplainPlan(container: HTMLElement, json: string): void {
	clearNode(container);
	let budget = maxOperators;
	const addNode = (parent: HTMLElement, value: unknown, depth: number): boolean => {
		if (!isNode(value) || --budget < 0 || depth > 64 || typeof value['Node Type'] !== 'string') {
			return false;
		}
		const node = append(parent, $('details.nyala-plan-node'));
		node.toggleAttribute('open', depth < 4);
		const summary = append(node, $('summary'));
		const name = [value['Node Type'], value['Index Name'], value['Relation Name'], value.Alias !== value['Relation Name'] && value.Alias].filter(part => typeof part === 'string');
		renderOperator(summary, maxOperators - budget, name.join(' · '), value);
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
		if (isNode(root) && renderMySQLPlan(container, root.query_block)) {
			return;
		}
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
