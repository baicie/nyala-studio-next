/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType } from '../../../../../base/browser/dom.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import type { Node } from '../../../../../base/common/json.js';
import { Disposable, toDisposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { defaultButtonStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import { gridJson } from '../common/nyalaGridWindow.js';

const pageSize = 64 * 1024;

/** In-place detail view. It never requests another page and keeps focus inside the results panel. */
export class NyalaGridInspector extends Disposable {
	private readonly content: HTMLElement;

	constructor(container: HTMLElement, label: string, value: string, close: () => void, copy: (value: string) => void) {
		super();
		const panel = append(container, $('.nyala-grid-inspector', { role: 'region', 'aria-label': label }));
		this._register(toDisposable(() => panel.remove()));
		const toolbar = append(panel, $('.nyala-grid-inspector-actions'));
		const createButton = (title: string, action: () => void) => {
			const button = this._register(new Button(toolbar, { ...defaultButtonStyles, small: true, secondary: true }));
			button.label = title;
			this._register(button.onDidClick(action));
			return button;
		};
		createButton(localize('nyala.grid.back', "Back to Results"), close);
		append(toolbar, $('.nyala-grid-inspector-label')).textContent = label;
		const json = gridJson(value);
		this.content = append(panel, $('.nyala-grid-inspector-content', { tabindex: 0, role: 'region', 'aria-label': label }));
		const content = this.content;
		let page = 0;
		let text = value;
		const raw = json && createButton(localize('nyala.grid.raw', "Raw"), () => display('raw'));
		const formatted = json && createButton(localize('nyala.grid.formatted', "Formatted"), () => display('formatted'));
		const tree = json && createButton(localize('nyala.grid.tree', "Tree"), () => display('tree'));
		const previous = createButton(localize('nyala.grid.previous', "Previous"), () => { page--; renderPage(); });
		const position = append(toolbar, $('span', { role: 'status' }));
		const next = createButton(localize('nyala.grid.next', "Next"), () => { page++; renderPage(); });
		const copyValue = createButton(localize('nyala.grid.copyValue', "Copy Value"), () => copy(text));
		const boundary = (offset: number) => {
			const code = text.charCodeAt(offset);
			return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset;
		};
		const renderPage = () => {
			const pages = Math.max(1, Math.ceil(text.length / pageSize));
			previous.enabled = page > 0;
			next.enabled = page + 1 < pages;
			previous.element.hidden = next.element.hidden = position.hidden = pages === 1;
			position.textContent = localize('nyala.grid.page', "{0} of {1}", page + 1, pages);
			clearNode(content);
			append(content, $('pre')).textContent = text.slice(boundary(page * pageSize), boundary((page + 1) * pageSize));
			this.focus();
		};
		const display = (mode: 'raw' | 'formatted' | 'tree') => {
			page = 0;
			text = mode === 'formatted' && json ? json.formatted : value;
			copyValue.enabled = text.length <= 2 * 1024 * 1024;
			if (raw && formatted && tree) {
				raw.checked = mode === 'raw';
				formatted.checked = mode === 'formatted';
				tree.checked = mode === 'tree';
			}
			if (mode === 'tree' && json) {
				previous.element.hidden = next.element.hidden = position.hidden = true;
				clearNode(content);
				renderJson(content, json.root, value, '', true);
				this.focus();
			} else {
				renderPage();
			}
		};
		this._register(addDisposableListener(panel, EventType.KEY_DOWN, event => {
			if (event.key === 'Escape') {
				event.preventDefault();
				event.stopPropagation();
				close();
			}
		}));
		display('raw');
	}

	focus(): void {
		this.content.scrollTop = this.content.scrollLeft = 0;
		this.content.focus({ preventScroll: true });
	}
}

/** The guarded parser limits nesting and token count. Keep duplicate keys and exact numeric literals. */
function renderJson(parent: HTMLElement, node: Node, text: string, prefix: string, expanded: boolean): void {
	const raw = (part: Node) => text.slice(part.offset, part.offset + part.length);
	if (node.type === 'property' && node.children?.length === 2) {
		renderJson(parent, node.children[1], text, raw(node.children[0]) + ': ', false);
	} else if (node.type === 'object' || node.type === 'array') {
		const children = node.children ?? [];
		const group = append(parent, $('details'));
		group.toggleAttribute('open', expanded);
		append(group, $('summary')).textContent = prefix + (node.type === 'object' ? `{ ${children.length} }` : `[ ${children.length} ]`);
		children.forEach((child, index) => renderJson(group, child, text, node.type === 'array' ? `${index}: ` : '', false));
	} else {
		append(parent, $('div')).textContent = prefix + raw(node);
	}
}
