/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/nyalaResults.css';
import { append, $, clearNode } from '../../../../../base/browser/dom.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { defaultButtonStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import { localize } from '../../../../../nls.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../../platform/keybinding/common/keybinding.js';
import { IOpenerService } from '../../../../../platform/opener/common/opener.js';
import { IThemeService } from '../../../../../platform/theme/common/themeService.js';
import { NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { IViewDescriptorService } from '../../../../common/views.js';
import { ViewPane } from '../../../../browser/parts/views/viewPane.js';
import { IViewletViewOptions } from '../../../../browser/parts/views/viewsViewlet.js';
import { INyalaQueryResultsService, INyalaQueryResultsState } from '../common/nyalaQueryResultsService.js';

export const NYALA_RESULTS_VIEW_ID = 'nyala.results.view';

export class NyalaResultsView extends ViewPane {

	static readonly ID = NYALA_RESULTS_VIEW_ID;

	private content: HTMLElement | undefined;
	private readonly controls = this._register(new DisposableStore());

	constructor(
		options: IViewletViewOptions,
		@IThemeService themeService: IThemeService,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IHoverService hoverService: IHoverService,
		@INyalaQueryResultsService private readonly resultsService: INyalaQueryResultsService,
	) {
		super(options, keybindingService, contextMenuService, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		const root = append(container, $('.nyala-results'));
		this.content = root;
		this._register(this.resultsService.onDidChange(() => this.update()));
		this.update();
	}

	private update(): void {
		const root = this.content;
		if (!root) {
			return;
		}
		const state = this.resultsService.active;
		const title = state.connectionName || localize('nyala.results.name', 'Results');
		this.updateTitle(state.connectionName ? localize('nyala.results.title', 'Results — {0}', state.connectionName) : title);
		this.controls.clear();
		clearNode(root);

		if (state.phase === 'empty') {
			append(root, $('p.nyala-results-empty')).textContent = localize('nyala.results.empty', 'Run a query to see its result here.');
			return;
		}

		const toolbar = append(root, $('.nyala-results-toolbar'));
		const source = append(toolbar, $('span.nyala-results-source'));
		source.textContent = title;
		source.title = title;
		const status = append(toolbar, $('span.nyala-results-status'));
		status.setAttribute('role', 'status');
		const summary = statusText(state);
		status.textContent = state.phase === 'ready' && state.elapsedMs !== undefined
			? localize('nyala.results.timedSummary', '· {0} · {1} ms', summary, state.elapsedMs)
			: localize('nyala.results.summary', '· {0}', summary);
		if (state.message) {
			append(root, $('p.nyala-results-message')).textContent = state.message;
		}
		if (state.canCancel) {
			this.button(toolbar, localize('nyala.results.cancel', 'Cancel Query'), () => this.resultsService.cancelActive());
		}
		if (state.phase !== 'ready') {
			return;
		}
		if (state.resultCount && state.resultIndex && state.resultCount > 1) {
			append(toolbar, $('span')).textContent = localize('nyala.results.number', 'Result {0} of {1}', state.resultIndex, state.resultCount);
			if (state.resultIndex < state.resultCount) {
				this.button(toolbar, localize('nyala.results.nextResult', 'Next Result'), () => this.resultsService.nextResult());
			}
		}
		if (state.hasMore) {
			this.button(toolbar, localize('nyala.results.nextPage', 'Next Page'), () => this.resultsService.nextPage());
		}
		const scroller = append(root, $('.nyala-results-table-container'));
		scroller.tabIndex = 0;
		const table = append(scroller, $('table.nyala-results-table'));
		table.setAttribute('aria-label', title);
		const head = append(table, $('thead'));
		const headRow = append(head, $('tr'));
		for (const column of state.columns) {
			const cell = append(headRow, $('th.nyala-results-column'));
			cell.setAttribute('scope', 'col');
			cell.textContent = column.name;
			cell.title = column.nativeType;
			cell.setAttribute('aria-label', localize('nyala.results.column', 'Column {0}, {1}, {2}', column.ordinal + 1, column.name, column.nativeType));
		}
		const body = append(table, $('tbody'));
		for (const row of state.rows) {
			const rowElement = append(body, $('tr.nyala-results-row'));
			for (let index = 0; index < state.columns.length; index++) {
				const cell = append(rowElement, $('td.nyala-results-cell'));
				const value = row[state.columns[index].ordinal];
				cell.textContent = value ? cellText(value) : '';
				if (value?.type === 'string' && value.value.length === 0) {
					cell.setAttribute('aria-label', localize('nyala.results.emptyString', 'Empty string'));
				}
				if (value?.type === 'null') {
					cell.classList.add('nyala-results-null');
				}
			}
		}
		if (state.rows.length === 0) {
			append(root, $('p.nyala-results-empty-rows')).textContent = localize('nyala.results.noRows', 'The query returned no rows.');
		}
	}

	private button(container: HTMLElement, label: string, run: () => void): void {
		const button = this.controls.add(new Button(container, { ...defaultButtonStyles, secondary: true, small: true }));
		button.label = label;
		this.controls.add(button.onDidClick(run));
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.content?.style.setProperty('height', `${height}px`);
		this.content?.style.setProperty('width', `${width}px`);
	}
}

function statusText(state: INyalaQueryResultsState): string {
	switch (state.phase) {
		case 'running': return localize('nyala.results.running', 'Running query…');
		case 'cancelling': return localize('nyala.results.cancelling', 'Cancellation requested…');
		case 'loading': return localize('nyala.results.loading', 'Loading rows…');
		case 'ready': {
			const end = state.rowOffset + state.rows.length;
			if (state.rowOffset || state.hasMore) {
				return localize('nyala.results.range', 'Rows {0}–{1}', state.rowOffset + 1, end);
			}
			return end === 1 ? localize('nyala.results.one', '1 row') : localize('nyala.results.total', '{0} rows', end);
		}
		case 'completed': return localize('nyala.results.completed', 'Query completed without a result set.');
		case 'failed': return localize('nyala.results.failed', 'The query failed.');
		case 'cancelled': return localize('nyala.results.cancelled', 'The query was cancelled.');
		case 'unknown': return localize('nyala.results.unknown', 'The query outcome is unknown.');
		case 'unavailable': return localize('nyala.results.unavailable', 'The result is unavailable.');
		default: return localize('nyala.results.empty', 'Run a query to see its result here.');
	}
}

export function cellText(cell: NyalaCell): string {
	switch (cell.type) {
		case 'null': return 'NULL';
		case 'bool': return cell.value ? 'true' : 'false';
		case 'int64':
		case 'decimal': return cell.text;
		case 'float64': return String(cell.value);
		case 'string': return cell.value;
		case 'timestampTz':
		case 'date': return cell.iso;
		case 'bytes': return `<bytes:${cell.encoding}:${cell.data.length}>`;
	}
}
