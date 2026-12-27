/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/nyalaAssistant.css';
import * as dom from '../../../../../base/browser/dom.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { Codicon } from '../../../../../base/common/codicons.js';
import { DisposableStore } from '../../../../../base/common/lifecycle.js';
import { localize, localize2 } from '../../../../../nls.js';
import { Action2, MenuId, MenuRegistry, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../../../../platform/contextkey/common/contextkey.js';
import { IEditorOptions } from '../../../../../platform/editor/common/editor.js';
import { SyncDescriptor } from '../../../../../platform/instantiation/common/descriptors.js';
import { IInstantiationService, ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { Registry } from '../../../../../platform/registry/common/platform.js';
import { IStorageService } from '../../../../../platform/storage/common/storage.js';
import { ITelemetryService } from '../../../../../platform/telemetry/common/telemetry.js';
import { IThemeService } from '../../../../../platform/theme/common/themeService.js';
import { EditorPaneDescriptor, IEditorPaneRegistry } from '../../../../browser/editor.js';
import { EditorPane } from '../../../../browser/parts/editor/editorPane.js';
import { EditorExtensions, IEditorOpenContext } from '../../../../common/editor.js';
import { EditorInput } from '../../../../common/editor/editorInput.js';
import { IEditorGroup } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { AssistantTask, usesAssistantTables } from '../common/nyalaAssistant.js';
import { NyalaQueryEditorInput } from '../common/nyalaQueryEditorInput.js';
import { NYALA_QUERY_SCHEME } from '../common/nyalaQueryResource.js';
import { NyalaSqlDialect } from '../common/nyalaSqlStatements.js';
import { NyalaAssistantInput } from './nyalaAssistantInput.js';
import { NyalaQueryEditorPane } from './nyalaQueryEditorPane.js';

const tasks: Record<AssistantTask, [string, string]> = {
	optimize: [localize('nyala.assistant.optimize', "Analyze a plan"), localize('nyala.assistant.optimizeHint', "Uses the last plan in this session. Choose one table for a local index suggestion. Run Explain Query first, or EXPLAIN QUERY PLAN in SQLite.")],
	generate: [localize('nyala.assistant.generate', "Write SQL"), localize('nyala.assistant.generateHint', "Choose tables and describe the rows, filters and sort order you need.")],
	schema: [localize('nyala.assistant.ask', "Ask about schema"), localize('nyala.assistant.askHint', "Choose tables and ask about their columns, types or possible relationships. Foreign keys are not verified.")],
	results: [localize('nyala.assistant.results', "Analyze results"), localize('nyala.assistant.resultsHint', "Uses counts from the current result window, up to 256 rows and 10 columns. Excludes cell values and column names.")],
	error: [localize('nyala.assistant.errorTask', "Diagnose an error"), localize('nyala.assistant.errorHint', "Uses the latest failure category and recovery guidance. Excludes SQL and the original error text.")],
	translate: [localize('nyala.assistant.convert', "Convert SQL dialect"), localize('nyala.assistant.convertHint', "Uses the selection when opening the assistant, or the query text. Literals become placeholders. Verify types and semantics before use.")]
};
const dialects: Record<NyalaSqlDialect, string> = { sqlite: 'SQLite', postgresql: 'PostgreSQL', mysql: 'MySQL' };
const { $, append } = dom;

class NyalaAssistantPane extends EditorPane {
	private root!: HTMLElement;
	private readonly session = this._register(new DisposableStore());
	private readonly controls = this._register(new DisposableStore());

	constructor(
		group: IEditorGroup,
		@ITelemetryService telemetry: ITelemetryService,
		@IThemeService theme: IThemeService,
		@IStorageService storage: IStorageService,
		@IEditorService private readonly editors: IEditorService,
	) {
		super(NyalaAssistantInput.ID, group, telemetry, theme, storage);
	}

	protected override createEditor(parent: HTMLElement): void {
		this.root = append(parent, $('.nyala-assistant', { tabIndex: -1 }));
	}

	override layout(dimension: dom.Dimension): void {
		dom.size(this.root, dimension.width, dimension.height);
	}

	override focus(): void {
		this.root.focus();
	}

	override async setInput(input: EditorInput, options: IEditorOptions | undefined, context: IEditorOpenContext, token: CancellationToken): Promise<void> {
		this.session.clear();
		await super.setInput(input, options, context, token);
		if (input instanceof NyalaAssistantInput && !token.isCancellationRequested) {
			this.session.add(input.onDidChange(() => this.render(input)));
			this.render(input);
		}
	}

	override clearInput(): void {
		this.controls.clear();
		this.session.clear();
		dom.clearNode(this.root);
		super.clearInput();
	}

	private button(parent: HTMLElement, action: string, label: string, run: () => void, primary = false): void {
		const button = append(parent, $('button', { type: 'button', 'data-action': action }, label));
		button.classList.toggle('primary', primary);
		this.controls.add(dom.addDisposableListener(button, 'click', run));
	}

	private select(parent: HTMLElement, action: string, label: string, choices: Record<string, string>, selected: string, change: (value: string) => void): void {
		const select = append(parent, $<HTMLSelectElement>('select', { 'aria-label': label, 'data-action': action }));
		for (const [key, value] of Object.entries(choices)) {
			append(select, $('option', { value: key }, value));
		}
		select.value = selected;
		this.controls.add(dom.addDisposableListener(select, 'change', () => change(select.value)));
	}

	private bindText(input: NyalaAssistantInput, field: 'question' | 'draft', control: HTMLTextAreaElement): void {
		control.value = input[field] ?? '';
		this.controls.add(dom.addDisposableListener(control, 'input', () => input.editText(field, control.value)));
		this.controls.add(input.onDidChangeText(changed => {
			if (field === changed && control.value !== input[field]) {
				control.value = input[field] ?? '';
			}
		}));
	}

	private render(input: NyalaAssistantInput): void {
		this.controls.clear();
		dom.clearNode(this.root);
		const page = append(this.root, $('.nyala-assistant-body'));
		const header = append(page, $('.actions'));
		append(header, $('h2', {}, input.getName()));
		if (input.closed || input.source.isDisposed()) {
			append(page, $('p', {}, localize('nyala.assistant.closed', "The source tab was closed. Open the assistant from another query.")));
			return;
		}
		append(header, $('span.dialect', {}, dialects[input.dialect]));
		this.button(header, 'source', input.source.getName(), () => this.editors.openEditor(input.source, { pinned: true }));
		const row = append(page, $('.actions'));
		this.select(row, 'task', localize('nyala.assistant.task', "Task"), Object.fromEntries(Object.entries(tasks).map(([k, v]) => [k, v[0]])), input.task, value => {
			input.task = value as AssistantTask;
			input.question = '';
			input.invalidate();
		});
		if (usesAssistantTables(input.task)) {
			this.button(row, 'tables', localize('nyala.assistant.choose', "Choose Tables"), () => input.prepare(true));
			append(row, $('span.names', {}, input.tables.map(t => t.schema ? t.schema + '.' + t.name : t.name).join(', ')));
		} else if (input.task === 'translate') {
			append(row, $('span', {}, '→'));
			this.select(row, 'target', localize('nyala.assistant.target', "Target dialect"), Object.fromEntries(Object.entries(dialects).filter(([key]) => key !== input.dialect)), input.target, value => {
				input.target = value as NyalaSqlDialect;
				input.invalidate();
			});
		}
		append(page, $('p.hint', {}, tasks[input.task][1]));
		const question = append(page, $<HTMLTextAreaElement>('textarea', {
			'data-action': 'question', 'aria-label': localize('nyala.assistant.question', "Question"),
			rows: 2, maxLength: 2000, spellcheck: false,
			placeholder: localize('nyala.assistant.prompt', "Ask a question. Leave out secrets and sensitive values.")
		}));
		question.readOnly = !!input.review || input.busy;
		this.bindText(input, 'question', question);
		const actions = append(page, $('.actions'));
		if (input.busy) {
			this.button(actions, 'cancel', localize('nyala.assistant.cancel', "Cancel"), () => input.invalidate());
		} else if (!input.shared) {
			this.button(actions, 'preview', localize('nyala.assistant.preview', "Preview Evidence"), () => input.prepare(false), !input.review);
			if (input.review) {
				this.button(actions, 'edit', localize('nyala.assistant.edit', "Edit Question"), () => input.invalidate());
			}
		} else {
			this.button(actions, 'check', localize('nyala.assistant.check', "Check Response"), () => input.check(), true);
			this.button(actions, 'revoke', localize('nyala.assistant.revoke', "Revoke Access"), () => input.revoke());
		}
		if (input.message || input.busy) {
			append(page, $('p.status', { role: 'status' }, input.busy ? localize('nyala.assistant.pending', "Working…") : input.message));
		}
		if (!input.review) {
			append(page, $('p.hint', {}, localize('nyala.assistant.private', "Preview is local. You decide what to share with Codex. Proposals never run automatically.")));
			return;
		}
		const { analysis, comparison, request } = input.review;
		if (analysis) {
			const head = append(page, $('.actions'));
			append(head, $('h3', {}, localize('nyala.assistant.diagnosis', "Plan diagnostics")));
			this.button(head, 'baseline', input.baseline ? localize('nyala.assistant.replace', "Replace Baseline") : localize('nyala.assistant.pin', "Save Baseline"), () => input.pin());
			if (analysis.metrics) {
				const stats = append(page, $('.plan-metrics'));
				const { scans, indexes, sorts } = analysis.metrics;
				const scale = Math.max(1, scans, indexes, sorts);
				const metric = (label: string, value: number) => {
					const cell = append(stats, $('.metric'));
					append(cell, $('span', {}, label));
					append(cell, $('strong', {}, String(value)));
					const bar = append(cell, $('.scale', { 'aria-hidden': 'true' }));
					append(bar, $('div')).style.width = (100 * value / scale) + '%';
				};
				metric(localize('nyala.assistant.scans', "Table scans"), scans);
				metric(localize('nyala.assistant.access', "Index accesses"), indexes);
				metric(localize('nyala.assistant.sorts', "Sort steps"), sorts);
			}
			append(page, $('pre', { 'data-action': 'findings' }, [...analysis.findings, ...analysis.limitations].join('\n')));
			if (comparison) {
				append(page, $('h3', {}, localize('nyala.assistant.compare', "Baseline → current plan")));
				append(page, $('pre', { 'data-action': 'comparison' }, comparison.join('\n')));
			}
		}
		const heading = append(page, $('.actions'));
		append(heading, $('h3', {}, localize('nyala.assistant.evidence', "Evidence for Codex")));
		if (!input.shared && !input.busy && !input.proposal) {
			this.button(heading, 'share', localize('nyala.assistant.share', "Share with Codex…"), () => input.share(), true);
		}
		append(page, $('pre.evidence', { 'data-action': 'evidence' }, request.evidence.map(item => item.id + '  [' + item.kind + ']  ' + item.text).join('\n')));
		if (input.proposal) {
			append(page, $('h3', {}, localize('nyala.assistant.answer', "Codex response · {0}", input.proposal.citations.join(', '))));
			append(page, $('pre', { 'data-action': 'summary' }, input.proposal.summary));
			append(page, $('h3', {}, localize('nyala.assistant.risks', "Risks and assumptions")));
			append(page, $('pre', {}, input.proposal.risks));
			const proposed = input.proposal.sql;
			if (proposed && proposed !== input.draft) {
				append(page, $('pre', {}, proposed));
				this.button(page, 'open-proposal', localize('nyala.assistant.separate', "Open Codex Draft Separately"), () => input.openDraft(proposed));
			}
		}
		if (input.draft !== undefined) {
			append(page, $('h3', {}, localize('nyala.assistant.review', "Review draft · not executed")));
			const split = append(page, $('.drafts'));
			const original = request.evidence.find(e => e.kind === 'sql');
			if (original) {
				append(split, $('pre.original', { 'aria-label': localize('nyala.assistant.original', "Redacted source") }, original.text));
			}
			const draft = append(split, $<HTMLTextAreaElement>('textarea', { 'aria-label': localize('nyala.assistant.draft', "Editable SQL draft"), 'data-action': 'draft', rows: 5, spellcheck: false, maxLength: 16384 }));
			this.bindText(input, 'draft', draft);
			const buttons = append(page, $('.actions'));
			this.button(buttons, 'open-draft', localize('nyala.assistant.open', "Open Unbound Draft"), () => input.openDraft(), true);
			this.button(buttons, 'discard', localize('nyala.assistant.discard', "Discard"), () => input.discard());
			append(page, $('p.hint', {}, localize('nyala.assistant.reviewHint', "Check placeholders, permissions, write costs and results before manually connecting a draft.")));
		}
	}
}

const commandId = 'nyala.query.assistant';
const title = localize2('nyala.assistant.title', "SQL Assistant");
Registry.as<IEditorPaneRegistry>(EditorExtensions.EditorPane).registerEditorPane(
	EditorPaneDescriptor.create(NyalaAssistantPane, NyalaAssistantInput.ID, title.value),
	[new SyncDescriptor(NyalaAssistantInput)]
);

registerAction2(class extends Action2 {
	constructor() {
		super({ id: commandId, category: localize2('nyala.assistant.category', 'Nyala'), title, f1: true });
	}
	override async run(accessor: ServicesAccessor): Promise<void> {
		const editors = accessor.get(IEditorService);
		const source = editors.activeEditor;
		if (!(source instanceof NyalaQueryEditorInput)) {
			accessor.get(INotificationService).info(localize('nyala.assistant.openTab', "Open a SQL query tab first."));
			return;
		}
		const existing = editors.editors.find((input): input is NyalaAssistantInput => input instanceof NyalaAssistantInput && input.source === source);
		const input = existing ?? accessor.get(IInstantiationService).createInstance(NyalaAssistantInput, source);
		const pane = editors.activeEditorPane;
		input.select(pane instanceof NyalaQueryEditorPane && source.getModel().getValueLength() <= 65536 ? pane.getSelectionText() : '');
		pane?.group.pinEditor(source);
		try {
			await editors.openEditor(input, { pinned: true, revealIfOpened: true });
		} finally {
			if (!existing && !editors.editors.includes(input)) {
				input.dispose();
			}
		}
	}
});

MenuRegistry.appendMenuItem(MenuId.EditorTitle, {
	command: { id: commandId, title, icon: Codicon.sparkle },
	when: ContextKeyExpr.equals('resourceScheme', NYALA_QUERY_SCHEME),
	group: 'navigation',
	order: 11,
});
