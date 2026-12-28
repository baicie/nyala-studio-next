/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { RunOnceScheduler } from '../../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { KeyCode } from '../../../../../base/common/keyCodes.js';
import { Disposable, DisposableStore, IDisposable, toDisposable } from '../../../../../base/common/lifecycle.js';
import { isCodeEditor } from '../../../../../editor/browser/editorBrowser.js';
import { Range } from '../../../../../editor/common/core/range.js';
import { FormattingOptions, TextEdit } from '../../../../../editor/common/languages.js';
import { ITextModel } from '../../../../../editor/common/model.js';
import { ILanguageFeaturesService } from '../../../../../editor/common/services/languageFeatures.js';
import { localize, localize2 } from '../../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ICommandService } from '../../../../../platform/commands/common/commands.js';
import { ContextKeyExpr } from '../../../../../platform/contextkey/common/contextkey.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../../platform/keybinding/common/keybindingsRegistry.js';
import { IMarkerService, MarkerSeverity } from '../../../../../platform/markers/common/markers.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { NYALA_OPEN_DATABASE_OBJECT } from '../../connections/common/nyalaCatalog.js';
import { INyalaConnectionService } from '../../connections/common/nyalaConnectionService.js';
import { NyalaQueryCompletionProvider } from '../common/nyalaQueryCompletion.js';
import { INyalaQueryDocumentService } from '../common/nyalaQueryDocumentService.js';
import { NYALA_QUERY_LANGUAGE_ID, NYALA_QUERY_SCHEME, queryIdOf } from '../common/nyalaQueryResource.js';
import { diagnoseNyalaSql, formatNyalaSql } from '../common/nyalaSqlLanguage.js';
import { nyalaLanguageLimit } from '../common/nyalaSqlTokens.js';
import { NyalaQueryEditorPane } from './nyalaQueryEditorPane.js';

const owner = 'nyala.query.syntax';
const selector = { scheme: NYALA_QUERY_SCHEME, language: NYALA_QUERY_LANGUAGE_ID, exclusive: true };

/** Register only on the local SQL editor. All metadata lookups share one bounded, session-scoped cache. */
export class NyalaQueryLanguage extends Disposable {
	private readonly provider: NyalaQueryCompletionProvider;

	constructor(
		@ILanguageFeaturesService features: ILanguageFeaturesService,
		@INyalaQueryDocumentService private readonly documents: INyalaQueryDocumentService,
		@INyalaConnectionService connections: INyalaConnectionService,
		@IMarkerService private readonly markers: IMarkerService,
	) {
		super();
		const provider = this.provider = new NyalaQueryCompletionProvider(documents, connections);
		this._register(features.completionProvider.register(selector, provider));
		this._register(features.hoverProvider.register(selector, provider));
		// Monaco promotes the range formatter to a document formatter. Registering both duplicates the picker entry.
		this._register(features.documentRangeFormattingEditProvider.register(selector, {
			displayName: 'Nyala SQL',
			provideDocumentRangeFormattingEdits: (model, range, options, token) => this.format(model, range, options, token),
		}));
	}

	// The keybinding resolver must see F12 at startup, even though language providers
	// are only created when a query model is opened.
	static registerDefinition(language: () => NyalaQueryLanguage | undefined): IDisposable {
		return registerAction2(class extends Action2 {
			constructor() {
				const when = ContextKeyExpr.equals('resourceScheme', NYALA_QUERY_SCHEME);
				super({
					id: 'nyala.query.openDefinition',
					title: localize2('nyala.query.openDefinition', "Nyala: Go to Database Object"),
					f1: true,
					precondition: when,
					menu: { id: MenuId.EditorContext, group: 'navigation', order: 1, when },
					keybinding: { primary: KeyCode.F12, weight: KeybindingWeight.WorkbenchContrib, when: ContextKeyExpr.has('editorTextFocus') },
				});
			}

			override async run(accessor: ServicesAccessor): Promise<void> {
				const editors = accessor.get(IEditorService);
				const commands = accessor.get(ICommandService);
				const notifications = accessor.get(INotificationService);
				const pane = editors.activeEditorPane;
				if (!(pane instanceof NyalaQueryEditorPane)) {
					return;
				}
				const editor = pane.getControl();
				if (!isCodeEditor(editor)) {
					return;
				}
				const model = editor.getModel();
				const position = editor.getPosition();
				if (!model || !position || pane.input?.getModel() !== model) {
					return;
				}
				const scope = new DisposableStore();
				const cancel = scope.add(new CancellationTokenSource());
				scope.add(editor.onDidChangeCursorPosition(() => cancel.cancel()));
				scope.add(editor.onDidChangeModel(() => cancel.cancel()));
				scope.add(editors.onDidActiveEditorChange(() => cancel.cancel()));
				try {
					const symbol = await language()?.provider.symbolAt(model, position, cancel.token);
					if (cancel.token.isCancellationRequested || editors.activeEditorPane !== pane || editor.getModel() !== model) {
						return;
					}
					if (symbol?.current()) {
						await commands.executeCommand(NYALA_OPEN_DATABASE_OBJECT, symbol.location);
					} else {
						notifications.info(localize('nyala.query.noDefinition', "Place the cursor on a table or an unambiguous column in a connected query."));
					}
				} finally {
					scope.dispose();
				}
			}
		});
	}

	private format(model: ITextModel, range: Range, options: FormattingOptions, token: CancellationToken): TextEdit[] {
		const id = queryIdOf(model.uri);
		const document = id && this.documents.peek(id);
		if (!document || document.isDisposed || token.isCancellationRequested || model.isDisposed() || model.getLanguageId() !== NYALA_QUERY_LANGUAGE_ID ||
			document.getModel() !== model || model.getValueLength() > nyalaLanguageLimit) {
			return [];
		}
		const indent = options.insertSpaces ? ' '.repeat(Math.max(1, Math.min(options.tabSize, 16))) : '\t';
		const text = formatNyalaSql(model.getValue(), document.context.binding?.driver ?? 'sqlite', indent, model.getEOL(), model.getOffsetAt(range.getStartPosition()), model.getOffsetAt(range.getEndPosition()));
		return text !== undefined && text !== model.getValueInRange(range) ? [{ range, text }] : [];
	}

	/** The resolver disposes this subscription together with the model reference. */
	track(model: ITextModel): IDisposable {
		const scope = new DisposableStore();
		const id = queryIdOf(model.uri);
		const document = id && this.documents.peek(id);
		if (!document || document.isDisposed) {
			return scope;
		}
		const clear = () => this.markers.remove(owner, [model.uri]);
		const check = scope.add(new RunOnceScheduler(() => {
			if (model.isDisposed() || document.isDisposed || model.getLanguageId() !== NYALA_QUERY_LANGUAGE_ID ||
				document.getModel() !== model || model.getValueLength() > nyalaLanguageLimit) {
				clear();
				return;
			}
			const problems = diagnoseNyalaSql(model.getValue(), document.context.binding?.driver ?? 'sqlite');
			this.markers.changeOne(owner, model.uri, problems.map(issue => ({
				...Range.fromPositions(model.getPositionAt(issue.start), model.getPositionAt(issue.end)),
				message: issue.message, source: 'Nyala SQL', severity: MarkerSeverity.Error,
			})));
		}, 250));
		scope.add(toDisposable(clear));
		scope.add(model.onDidChangeContent(() => check.schedule()));
		scope.add(model.onDidChangeLanguage(() => check.schedule()));
		scope.add(document.context.onDidChangeBinding(() => check.schedule()));
		check.schedule();
		return scope;
	}
}
