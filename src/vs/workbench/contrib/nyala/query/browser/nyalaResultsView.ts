/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/nyalaResults.css';
import { append, $, clearNode, isAncestorOfActiveElement, isHTMLElement } from '../../../../../base/browser/dom.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { defaultButtonStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import { localize } from '../../../../../nls.js';
import { IClipboardService } from '../../../../../platform/clipboard/common/clipboardService.js';
import { IConfigurationService } from '../../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../../platform/keybinding/common/keybinding.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IOpenerService } from '../../../../../platform/opener/common/opener.js';
import { IThemeService } from '../../../../../platform/theme/common/themeService.js';
import { renderExplainPlan } from './nyalaExplainPlan.js';
import { NyalaResultsGrid } from './nyalaResultsGrid.js';
import { IViewDescriptorService } from '../../../../common/views.js';
import { ViewPane } from '../../../../browser/parts/views/viewPane.js';
import { IViewletViewOptions } from '../../../../browser/parts/views/viewsViewlet.js';
import { INyalaScriptProgress, NyalaScriptStatus } from '../common/nyalaScriptRun.js';
import { INyalaResultExportService } from '../common/nyalaResultExport.js';
import { INyalaQueryResultsService, INyalaQueryResultsState } from '../common/nyalaQueryResultsService.js';

export const NYALA_RESULTS_VIEW_ID = 'nyala.results.view';

export class NyalaResultsView extends ViewPane {

	static readonly ID = NYALA_RESULTS_VIEW_ID;

	private content: HTMLElement | undefined;
	private plan: HTMLElement | undefined;
	private planRows: INyalaQueryResultsState['rows'] | undefined;
	private summary: HTMLElement | undefined;
	private grid: NyalaResultsGrid | undefined;
	private displayedResult: string | undefined;
	private readonly controls = this._register(new DisposableStore());

	constructor(
		options: IViewletViewOptions,
		@IThemeService themeService: IThemeService,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService private readonly gridMenus: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IHoverService hoverService: IHoverService,
		@IQuickInputService private readonly quickInput: IQuickInputService,
		@IClipboardService private readonly clipboardService: IClipboardService,
		@INotificationService private readonly notificationService: INotificationService,
		@INyalaResultExportService private readonly exportsService: INyalaResultExportService,
		@INyalaQueryResultsService private readonly resultsService: INyalaQueryResultsService,
	) {
		super(options, keybindingService, gridMenus, configurationService, contextKeyService, viewDescriptorService, instantiationService, openerService, themeService, hoverService);
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);
		const root = append(container, $('.nyala-results'));
		this.content = root;
		this.summary = append(root, $('.nyala-results-summary'));
		this.plan = append(root, $('.nyala-explain-plan'));
		this.plan.tabIndex = 0;
		this.plan.setAttribute('role', 'region');
		this.plan.setAttribute('aria-label', localize('nyala.plan.aria', 'Estimated query plan'));
		this.grid = this._register(new NyalaResultsGrid(root, () => this.resultsService.nextPage(), text => {
			this.clipboardService.writeText(text).catch(() => {
				this.notificationService.error(localize('nyala.results.clipboardFailed', "Could not write the selection to the clipboard."));
			});
		}, { contextMenus: this.gridMenus, quickInput: this.quickInput, notifications: this.notificationService }));
		this._register(this.grid.onDidChangeSelection(change => {
			if (change === 'expired') {
				this.notificationService.warn(localize('nyala.results.expiredSelection', "The selection was cleared because some rows are no longer cached. Run the query again to select those rows."));
			}
		}));
		this._register(this.resultsService.onDidChange(() => this.update()));
		this.update();
	}

	override focus(): void {
		super.focus();
		if (this.plan && !this.plan.hidden) {
			this.plan.focus();
		} else {
			this.grid?.focus();
		}
	}

	private update(): void {
		const root = this.summary;
		if (!root) {
			return;
		}
		const state = this.resultsService.active;
		const title = state.connectionName || localize('nyala.results.name', 'Results');
		this.updateTitle(state.connectionName ? localize('nyala.results.title', 'Results — {0}', state.connectionName) : title);
		this.grid?.update(state, title);
		if (this.plan) {
			const cell = state.isExplain && state.phase === 'ready' ? state.rows[0]?.[0] : undefined;
			this.plan.hidden = cell?.type !== 'string';
			if (cell?.type === 'string') {
				if (this.planRows !== state.rows) {
					renderExplainPlan(this.plan, cell.value);
					this.planRows = state.rows;
				}
			} else if (this.planRows) {
				clearNode(this.plan);
				this.planRows = undefined;
			}
		}
		if (state.phase === 'loading' && state.rows.length && state.resultId === this.displayedResult) {
			// Keep the toolbar and its focus stable during an automatic page request.
			return;
		}
		// When paging replaces a focused toolbar control, keep keyboard navigation in the grid.
		if (isAncestorOfActiveElement(root) && state.rows.length) {
			this.grid?.focus();
		}
		this.displayedResult = state.resultId;
		this.controls.clear();
		clearNode(root);

		if (state.phase === 'empty') {
			append(root, $('p.nyala-results-empty')).textContent = localize('nyala.results.empty', 'Run a query to see its result here.');
			return;
		}

		if (state.script) {
			this.renderScript(root, state.script);
		}
		const toolbar = append(root, $('.nyala-results-toolbar'));
		const source = append(toolbar, $('span.nyala-results-source'));
		source.textContent = title;
		source.title = title;
		const status = append(toolbar, $('span.nyala-results-status'));
		status.setAttribute('role', 'status');
		if (state.hasMore || state.rowOffset) {
			status.title = localize('nyala.results.window', 'The range shows the rows still available to scroll back to. The time measures initial execution. Run the query again to start over.');
		}
		const summary = statusText(state);
		status.textContent = (state.phase === 'ready' || state.phase === 'stopped') && state.elapsedMs !== undefined
			? localize('nyala.results.timedSummary', '· {0} · {1} ms', summary, state.elapsedMs)
			: localize('nyala.results.summary', '· {0}', summary);
		if (state.message) {
			append(root, $('p.nyala-results-message')).textContent = state.message;
		}
		if (!state.isExplain && state.rows.length && this.grid) {
			const grid = this.grid;
			this.button(toolbar, localize('nyala.results.actions', "Grid Actions…"), () => grid.showActions());
			const copy = this.button(toolbar, localize('nyala.results.copy', "Copy"), () => grid.copy(false));
			const headers = this.button(toolbar, localize('nyala.results.copyWithHeaders', "Copy with Headers"), () => grid.copy(true));
			const updateButtons = () => {
				copy.enabled = headers.enabled = grid.hasSelection;
			};
			this.controls.add(grid.onDidChangeSelection(updateButtons));
			updateButtons();
		}
		if (state.exportExecutionId) {
			this.button(toolbar, localize('nyala.results.exportCsv', 'Export CSV'), () => this.exportsService.save('csv'));
			this.button(toolbar, localize('nyala.results.exportJson', 'Export JSON'), () => this.exportsService.save('json'));
		}
		if (state.canCancel) {
			const label = state.script ? localize('nyala.script.cancel', "Cancel Script") : state.resultId ? localize('nyala.results.stop', 'Stop Reading') : localize('nyala.results.cancel', 'Cancel Query');
			this.button(toolbar, label, () => this.resultsService.cancelActive());
		}
		if (state.phase !== 'ready' && state.phase !== 'stopped') {
			return;
		}
		if (!state.script && state.resultCount && state.resultIndex && state.resultCount > 1) {
			append(toolbar, $('span')).textContent = localize('nyala.results.number', 'Result {0} of {1}', state.resultIndex, state.resultCount);
			if (state.resultIndex < state.resultCount) {
				this.button(toolbar, localize('nyala.results.nextResult', 'Next Result'), () => this.resultsService.nextResult());
			}
		}
		if (state.hasMore) {
			this.button(toolbar, localize('nyala.results.nextPage', 'Next Page'), () => this.grid?.nextPage());
		}
		if (state.phase === 'ready' && state.rows.length === 0 && !state.message) {
			append(root, $('p.nyala-results-empty-rows')).textContent = localize('nyala.results.noRows', 'The query returned no rows.');
		}
	}

	private renderScript(root: HTMLElement, script: INyalaScriptProgress): void {
		const bar = append(root, $('.nyala-script-controls'));
		const strip = append(bar, $('.nyala-script-steps'));
		strip.setAttribute('role', 'group');
		strip.setAttribute('aria-label', localize('nyala.script.results', "Statement results"));
		for (const [index, step] of script.steps.entries()) {
			const text = scriptStepText(index, step.status, step.elapsedMs);
			const button = this.button(strip, text, () => this.resultsService.selectStatement(index));
			button.element.setAttribute('aria-pressed', String(script.selected === index));
			button.element.dataset.status = step.status;
			button.element.title = step.message ? text + ' · ' + step.message : text;
		}
		const selectedStep = strip.children.item(script.selected);
		if (isHTMLElement(selectedStep)) {
			strip.scrollLeft = Math.max(0, selectedStep.offsetLeft - strip.clientWidth / 2);
		}
		this.button(bar, localize('nyala.script.log', "Execution Log…"), async () => {
			const selected = await this.quickInput.pick(script.steps.map((step, index) => ({
				index, label: scriptStepText(index, step.status, step.elapsedMs), description: step.message,
			})), { placeHolder: localize('nyala.script.log.pick', "Select a statement to show its result") });
			if (selected && this.resultsService.active.script?.id === script.id) {
				this.resultsService.selectStatement(selected.index);
			}
		});
	}

	private button(container: HTMLElement, label: string, run: () => void): Button {
		const button = this.controls.add(new Button(container, { ...defaultButtonStyles, secondary: true, small: true }));
		button.label = label;
		this.controls.add(button.onDidClick(run));
		return button;
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);
		this.content?.style.setProperty('height', `${height}px`);
		this.content?.style.setProperty('width', `${width}px`);
	}
}

function scriptStepText(index: number, status: NyalaScriptStatus, elapsed?: number): string {
	const labels: Record<NyalaScriptStatus, string> = {
		pending: localize('nyala.script.pending', "Pending"),
		running: localize('nyala.script.running', "Running"),
		completed: localize('nyala.script.done', "Completed"),
		skipped: localize('nyala.script.skipped', "Skipped"),
		failed: localize('nyala.script.error', "Failed"),
		cancelled: localize('nyala.script.cancelled', "Cancelled"),
		unknown: localize('nyala.script.unknownStatus', "Unknown"),
	};
	return elapsed === undefined
		? localize('nyala.script.step', "{0} · {1}", index + 1, labels[status])
		: localize('nyala.script.time', "{0} · {1} · {2} ms", index + 1, labels[status], elapsed);
}

function statusText(state: INyalaQueryResultsState): string {
	switch (state.phase) {
		case 'running': return localize('nyala.results.running', 'Running query…');
		case 'cancelling': return localize('nyala.results.cancelling', 'Cancellation requested…');
		case 'loading': return localize('nyala.results.loading', 'Loading rows…');
		case 'stopped': return state.rows.length
			? localize('nyala.results.stoppedAt', 'Rows {0}\u2013{1} · Reading stopped', state.rowOffset + 1, state.rowOffset + state.rows.length)
			: localize('nyala.results.stopped', 'Reading stopped');
		case 'ready': {
			if (state.isExplain) {
				return localize('nyala.plan.heading', 'Estimated plan · EXPLAIN without ANALYZE');
			}
			const end = state.rowOffset + state.rows.length;
			if (state.rowOffset && !state.hasMore && !state.message) {
				return localize('nyala.results.lastRows', 'Rows {0}\u2013{1} · End', state.rowOffset + 1, end);
			}
			if (state.rowOffset || state.hasMore || state.message) {
				return localize('nyala.results.range', 'Rows {0}\u2013{1}', state.rowOffset + 1, end);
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
