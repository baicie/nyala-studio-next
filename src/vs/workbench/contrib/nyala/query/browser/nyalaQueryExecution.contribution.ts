/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The execution commands of N-203. They resolve the SQL, never the target: the target comes
// from the execution service's snapshot, which asks the pane's context whether it can run.
//
// The commands do not log SQL text, connection paths or parameters; a failure notification names
// the error the runtime returned and nothing else (ADR 0008 section 7).

import { Codicon } from '../../../../../base/common/codicons.js';
import { Disposable, MutableDisposable, IDisposable } from '../../../../../base/common/lifecycle.js';
import { KeyCode, KeyMod } from '../../../../../base/common/keyCodes.js';
import { localize, localize2 } from '../../../../../nls.js';
import { Action2, MenuId, registerAction2 } from '../../../../../platform/actions/common/actions.js';
import { ContextKeyExpr, IContextKeyService, RawContextKey } from '../../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { InstantiationType, registerSingleton } from '../../../../../platform/instantiation/common/extensions.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { KeybindingWeight } from '../../../../../platform/keybinding/common/keybindingsRegistry.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { INyalaQueryExecuteParamsBindingsItem } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../../common/contributions.js';
import { INyalaQueryContextService } from '../common/nyalaQueryContext.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { NyalaQueryEditorInput } from '../common/nyalaQueryEditorInput.js';
import { INyalaQueryExecutionService, NyalaQueryExecutionService, singleSelectMessage, supportsExplain } from '../common/nyalaQueryExecutionService.js';
import { INyalaQueryResultsService } from '../common/nyalaQueryResultsService.js';
import { parseBinding } from '../common/nyalaBindings.js';
import { countParameters, countStatements, NyalaSqlDialect, statementAt } from '../common/nyalaSqlStatements.js';
import { NYALA_QUERY_SCHEME } from '../common/nyalaQueryResource.js';
import { NyalaQueryEditorPane } from './nyalaQueryEditorPane.js';
import { INyalaWriteService, NyalaWriteService } from '../common/nyalaWrites.js';
import { promptSecret } from '../../bootstrap/browser/nyalaSecretInput.js';

export const NYALA_EXPLAIN_COMMAND_ID = 'nyala.query.explain';
export const NYALA_EXECUTE_COMMAND_ID = 'nyala.query.execute';
export const NYALA_EXECUTE_SELECTION_COMMAND_ID = 'nyala.query.executeSelection';
export const NYALA_EXECUTE_SCRIPT_COMMAND_ID = 'nyala.query.executeScript';
export const NYALA_BEGIN_TRANSACTION_COMMAND_ID = 'nyala.query.beginTransaction';
export const NYALA_COMMIT_TRANSACTION_COMMAND_ID = 'nyala.query.commitTransaction';
export const NYALA_ROLLBACK_TRANSACTION_COMMAND_ID = 'nyala.query.rollbackTransaction';
export const NYALA_ACKNOWLEDGE_TRANSACTION_COMMAND_ID = 'nyala.query.acknowledgeTransaction';

registerSingleton(INyalaWriteService, NyalaWriteService, InstantiationType.Delayed);
registerSingleton(INyalaQueryExecutionService, NyalaQueryExecutionService, InstantiationType.Delayed);

/** Only a focused Nyala query tab may run; the workbench keybinding uses the same condition. */
const QUERY_EDITOR_WHEN = ContextKeyExpr.and(
	ContextKeyExpr.equals('resourceScheme', NYALA_QUERY_SCHEME),
	ContextKeyExpr.has('editorTextFocus'),
);

type ExecutionCommand = 'execute' | 'selection';

/**
 * Resolves what to run for one command. `undefined` means the command refused, and the notification
 * already explained why; the caller must not send anything.
 */
function resolveSql(pane: NyalaQueryEditorPane, command: ExecutionCommand, driver: NyalaSqlDialect | undefined, notify: (message: string) => void): { sql: string; mode: 'statement' | 'selection' } | undefined {
	const selection = pane.getSelectionText();
	// A selection of spaces or newlines is still a selection: the user deliberately selected
	// something, so the command must not fall back to the statement under the cursor. Falling back
	// would turn "select the blank line after a DELETE and press Ctrl+Enter" into running the DELETE.
	const hasSelection = pane.hasSelection();

	const singleSelect = driver && driver !== 'sqlite' ? singleSelectMessage(driver) : undefined;

	if (command === 'selection' || (command === 'execute' && hasSelection)) {
		if (!hasSelection || selection.trim().length === 0) {
			notify(singleSelect ?? localize('nyala.query.execute.emptySelection', 'The selection contains no SQL. Select a statement, or use Nyala: Execute Script.'));
			return undefined;
		}
		const count = countStatements(selection, driver);
		if (count === undefined) {
			notify(singleSelect ?? localize('nyala.query.execute.unreliableSelection', 'This selection cannot be split into statements reliably. Select one statement, or use Nyala: Execute Script.'));
			return undefined;
		}
		if (count === 0) {
			notify(localize('nyala.query.execute.noStatementSelection', 'The selection contains no SQL statement.'));
			return undefined;
		}
		if (count > 1) {
			// `selection` mode runs exactly one statement in v1. Running only the first would be a
			// silent partial execution of a write script, which is the failure this guard prevents.
			notify(singleSelect ?? localize('nyala.query.execute.multiSelection', 'The selection contains more than one statement. Use Nyala: Execute Script to run all of them.'));
			return undefined;
		}
		return { sql: selection, mode: 'selection' };
	}

	const statement = statementAt(pane.getText(), pane.getCursorOffset(), driver);
	if (!statement.ok) {
		notify(singleSelect ?? localize('nyala.query.execute.unreliable', 'This text cannot be split into statements reliably ({0}). Select one statement, or use Nyala: Execute Script.', statement.reason));
		return undefined;
	}
	if (!statement.statement) {
		notify(localize('nyala.query.execute.noStatement', 'There is no SQL statement at the cursor.'));
		return undefined;
	}
	return { sql: statement.statement.text, mode: 'statement' };
}

async function runExecutionCommand(accessor: ServicesAccessor, command: ExecutionCommand | 'explain' | 'dml'): Promise<void> {
	const editorService = accessor.get(IEditorService);
	const notifications = accessor.get(INotificationService);
	const executionService = accessor.get(INyalaQueryExecutionService);

	const input = editorService.activeEditor;
	const pane = editorService.activeEditorPane;
	if (!(input instanceof NyalaQueryEditorInput) || !(pane instanceof NyalaQueryEditorPane)) {
		// The keybinding's `when` only controls availability; the handler checks again, so a command
		// invoked from the palette cannot act on an unrelated editor.
		notifications.info(localize('nyala.query.execute.notActive', 'Open a Nyala query tab first.'));
		return;
	}

	const writes = accessor.get(INyalaQueryContextService).transactions;
	const dialogs = accessor.get(IDialogService);
	const context = input.getContext();
	const target = context.transaction;
	const version = input.getModel().getVersionId();
	if (command === 'dml' && (!target?.write || context.transactionState !== 'active')) {
		notifications.warn(localize('nyala.write.required', "Use Nyala: Begin Write Transaction in a connected query tab first."));
		return;
	}
	const resolved = resolveSql(pane, command === 'selection' ? 'selection' : 'execute', input.getContext().binding?.driver, message => notifications.warn(message));
	if (!resolved) {
		return;
	}

	const binding = context.binding;
	const dialect = binding?.driver ?? 'sqlite';
	const count = countParameters(resolved.sql, dialect, command === 'dml' ? 'write' : 'read');
	if (command === 'dml' && (count === undefined || resolved.sql.length > 16384 || new TextEncoder().encode(resolved.sql).byteLength > 16384)) {
		notifications.warn(localize('nyala.write.limit', "Use one DML statement up to 16 KiB and at most 64 parameters. Use each PostgreSQL parameter once, in order from $1."));
		return;
	}
	if (count === undefined) {
		notifications.warn(localize('nyala.query.bind.invalid', "Use one complete statement with up to 64 parameters. Use ? for SQLite or MySQL, or consecutive $1, $2, … for PostgreSQL."));
		return;
	}
	const bindings: INyalaQueryExecuteParamsBindingsItem[] = [];
	if (count) {
		if (command === 'explain' || !binding || !context.readOnly) {
			notifications.warn(localize('nyala.query.bind.single', "To bind parameters, execute a single statement on a read-only connection."));
			return;
		}
		const quickInput = accessor.get(IQuickInputService);
		for (let index = 1; index <= count; index++) {
			const value = await promptSecret(quickInput, {
				title: localize('nyala.query.bind.title', "{0} · Parameter {1} of {2}", binding.profileName, index, count),
				prompt: localize('nyala.query.bind.prompt', "Enter a number, true, false, NULL or text. Prefix with text: to force a string."),
				placeHolder: dialect === 'postgresql' ? '$' + index : '? ' + index,
				validateInput: async text => parseBinding(text) ? undefined : localize('nyala.query.bind.size', "Enter a 64-bit integer, a finite number or up to 4,096 bytes of text.")
			});
			if (value === undefined) {
				return;
			}
			const param = parseBinding(value);
			if (!param || editorService.activeEditor !== input || input.isDisposed() || input.getModel().getVersionId() !== version
				|| context.binding !== binding || context.transaction !== target || context.isDisposed) {
				notifications.warn(localize('nyala.query.bind.changed', "The editor or session changed. Run the statement again."));
				return;
			}
			bindings.push(param);
		}
	}

	if (command === 'dml' && target?.write) {
		const confirmation = await dialogs.confirm({
			type: 'warning', custom: true,
			message: localize('nyala.write.preview', "Run one DML statement on {0} without committing?", target.binding.profileName),
			detail: resolved.sql,
			checkbox: { label: localize('nyala.write.reviewed', "I reviewed the SQL and the intended rows."), checked: false },
			primaryButton: localize('nyala.write.run', "Run DML"),
			cancelButton: localize('nyala.write.cancel', "Cancel"),
		});
		if (!confirmation.confirmed || !confirmation.checkboxChecked) {
			return;
		}
		if (editorService.activeEditor !== input || input.isDisposed() || input.getModel().getVersionId() !== version
			|| context.transaction !== target || context.binding !== binding || context.isDisposed) {
			notifications.warn(localize('nyala.query.bind.changed', "The editor or session changed. Run the statement again."));
			return;
		}
		const error = await writes.change(context, { statements: [{ sql: resolved.sql, ...(bindings.length ? { bindings } : {}) }] });
		if (error) {
			notifications.warn(error);
		} else if (context.transaction?.write && context.transactionState === 'active') {
			notifications.info(localize('nyala.write.count', "{0} rows affected. Changes are pending until you commit.", context.transaction.write.affectedRows - target.write.affectedRows));
		}
		return;
	}

	const result = await executionService.execute(input.queryId, resolved.sql, command === 'explain' ? 'explain' : resolved.mode, bindings.length ? { bindings } : undefined);
	if (!result.ok) {
		notifications.warn(result.message);
	}
}

class NyalaExecuteAction extends Action2 {

	constructor() {
		super({
			id: NYALA_EXECUTE_COMMAND_ID,
			icon: Codicon.play,
			menu: {
				id: MenuId.EditorTitle,
				group: 'navigation',
				order: 1,
				when: ContextKeyExpr.equals('resourceScheme', NYALA_QUERY_SCHEME),
			},
			title: localize2('nyala.query.execute', 'Nyala: Execute'),
			f1: true,
			keybinding: {
				primary: KeyMod.CtrlCmd | KeyCode.Enter,
				weight: KeybindingWeight.WorkbenchContrib,
				when: QUERY_EDITOR_WHEN,
			},
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await runExecutionCommand(accessor, 'execute');
	}
}

class NyalaExecuteSelectionAction extends Action2 {

	constructor() {
		super({
			id: NYALA_EXECUTE_SELECTION_COMMAND_ID,
			title: localize2('nyala.query.executeSelection', 'Nyala: Execute Selection'),
			f1: true,
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await runExecutionCommand(accessor, 'selection');
	}
}

async function runScriptCommand(accessor: ServicesAccessor, selected: boolean, continueOnError: boolean): Promise<void> {
	const editors = accessor.get(IEditorService);
	const notifications = accessor.get(INotificationService);
	const input = editors.activeEditor;
	const pane = editors.activeEditorPane;
	if (!(input instanceof NyalaQueryEditorInput) || !(pane instanceof NyalaQueryEditorPane)) {
		notifications.info(localize('nyala.script.editor', "Open a Nyala query tab first."));
		return;
	}
	if (input.getContext().transaction) {
		notifications.warn(localize('nyala.script.transaction', "Use Nyala: Execute to run one read-only statement at a time in a transaction."));
		return;
	}
	const sql = selected ? pane.getSelectionText() : pane.getText();
	if (!sql.trim()) {
		notifications.warn(selected
			? localize('nyala.script.select', "Select the SQL statements to run.")
			: localize('nyala.script.empty', "This query tab has no SQL to run."));
		return;
	}
	const failure = await accessor.get(INyalaQueryResultsService).runScript(input.queryId, sql, continueOnError);
	if (failure) {
		notifications.warn(failure);
	}
}

for (const [id, title, selected, continueOnError] of [
	['nyala.query.executeSelectedScript', localize2('nyala.script.selected', "Nyala: Execute Selected Script"), true, false],
	['nyala.query.continueScript', localize2('nyala.script.continue', "Nyala: Execute Script and Continue on Error"), false, true],
	['nyala.query.continueSelectedScript', localize2('nyala.script.continueSelected', "Nyala: Execute Selected Script and Continue on Error"), true, true],
] as const) {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id, title, f1: true,
				precondition: ContextKeyExpr.equals('resourceScheme', NYALA_QUERY_SCHEME),
				menu: { id: MenuId.EditorTitle, group: 'nyala_script', when: ContextKeyExpr.equals('resourceScheme', NYALA_QUERY_SCHEME) },
			});
		}
		override run(accessor: ServicesAccessor): Promise<void> {
			return runScriptCommand(accessor, selected, continueOnError);
		}
	});
}

class NyalaExecuteScriptAction extends Action2 {

	constructor() {
		super({
			id: NYALA_EXECUTE_SCRIPT_COMMAND_ID,
			menu: { id: MenuId.EditorTitle, group: 'nyala_script', order: 1, when: ContextKeyExpr.equals('resourceScheme', NYALA_QUERY_SCHEME) },
			title: localize2('nyala.query.executeScript', 'Nyala: Execute Script'),
			f1: true,
			keybinding: {
				primary: KeyMod.Shift | KeyMod.CtrlCmd | KeyCode.Enter,
				weight: KeybindingWeight.WorkbenchContrib,
				when: QUERY_EDITOR_WHEN,
			},
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		await runScriptCommand(accessor, false, false);
	}
}

const canExplain = new RawContextKey<boolean>('nyala.canExplain', false);
const writeState = new RawContextKey<string>('nyala.writeState', '');
const transactionState = new RawContextKey<string>('nyala.transactionState', '');

class NyalaExplainContext extends Disposable {
	static readonly ID = 'workbench.contrib.nyalaExplainContext';

	constructor(
		@IContextKeyService keys: IContextKeyService,
		@IEditorService editors: IEditorService,
		@INyalaQueryContextService queries: INyalaQueryContextService,
	) {
		super();
		const enabled = canExplain.bindTo(keys);
		const transaction = transactionState.bindTo(keys);
		const write = writeState.bindTo(keys);
		const binding = this._register(new MutableDisposable<IDisposable>());
		const sync = () => {
			const input = editors.activeEditor;
			const context = input instanceof NyalaQueryEditorInput ? input.getContext() : undefined;
			const update = () => {
				enabled.set(!!context && !context.transaction && supportsExplain(context.binding?.driver, queries.runtimeState) && context.canExecute(queries.runtimeState));
				const active = context?.transactionState === 'active' && context.transaction?.write;
				write.set(active ? active.savepointRows === undefined ? 'active' : 'saved'
					: queries.runtimeState.supportsWrites && context?.binding && context.transactionState === 'idle' ? 'available' : '');
				transaction.set(context && (context.transactionIssue || (queries.runtimeState.supportsTransactions && context.readOnly && context.binding)) ? context.transactionState : '');
			};
			binding.value = context?.onDidChangeBinding(update);
			update();
		};
		this._register(editors.onDidActiveEditorChange(sync));
		sync();
	}
}

registerWorkbenchContribution2(NyalaExplainContext.ID, NyalaExplainContext, WorkbenchPhase.AfterRestored);

const writable = ContextKeyExpr.or(writeState.isEqualTo('active'), writeState.isEqualTo('saved'));

for (const [action, id, title, when, order] of [
	['write', 'nyala.query.beginWrite', localize2('nyala.write.begin', "Nyala: Begin Write Transaction"), writeState.isEqualTo('available'), 5],
	['dml', 'nyala.query.executeDml', localize2('nyala.write.execute', "Nyala: Execute DML"), writable, 6],
	['create', 'nyala.query.createSavepoint', localize2('nyala.write.create', "Nyala: Create Savepoint"), writeState.isEqualTo('active'), 7],
	['undo', 'nyala.query.rollbackSavepoint', localize2('nyala.write.undo', "Nyala: Roll Back to Savepoint"), writeState.isEqualTo('saved'), 8],
	['release', 'nyala.query.releaseSavepoint', localize2('nyala.write.release', "Nyala: Release Savepoint"), writeState.isEqualTo('saved'), 9],
	['begin', NYALA_BEGIN_TRANSACTION_COMMAND_ID, localize2('nyala.tx.begin', "Nyala: Begin Transaction"), transactionState.isEqualTo('idle'), 1],
	['commit', NYALA_COMMIT_TRANSACTION_COMMAND_ID, localize2('nyala.tx.commit', "Nyala: Commit Transaction"), transactionState.isEqualTo('active'), 2],
	['rollback', NYALA_ROLLBACK_TRANSACTION_COMMAND_ID, localize2('nyala.tx.rollback', "Nyala: Rollback Transaction"), ContextKeyExpr.or(transactionState.isEqualTo('active'), transactionState.isEqualTo('rollback-only')), 3],
	['acknowledge', NYALA_ACKNOWLEDGE_TRANSACTION_COMMAND_ID, localize2('nyala.tx.ack', "Nyala: Acknowledge Transaction Outcome"), transactionState.isEqualTo('unknown'), 4],
] as const) {
	registerAction2(class extends Action2 {
		constructor() {
			super({
				id, title, f1: true,
				menu: { id: MenuId.EditorTitle, group: '2_transactions', order, when: ContextKeyExpr.and(ContextKeyExpr.equals('resourceScheme', NYALA_QUERY_SCHEME), when) },
			});
		}

		override async run(accessor: ServicesAccessor): Promise<void> {
			const input = accessor.get(IEditorService).activeEditor;
			const notifications = accessor.get(INotificationService);
			if (!(input instanceof NyalaQueryEditorInput)) {
				notifications.info(localize('nyala.tx.noQuery', "Open a Nyala query tab first."));
				return;
			}
			const context = input.getContext();
			if (action === 'acknowledge') {
				if (context.transactionState === 'unknown') {
					context.acknowledgeTransaction();
					notifications.info(localize('nyala.tx.acknowledged', "Outcome acknowledged. Reconnect, then use Nyala: Change Query Connection."));
				}
				return;
			}
			const transactions = accessor.get(INyalaQueryContextService).transactions;
			if (action === 'dml') {
				return runExecutionCommand(accessor, 'dml');
			}
			const execution = accessor.get(INyalaQueryExecutionService);
			const editors = accessor.get(IEditorService);
			let message: string | undefined;
			if (action === 'write') {
				const binding = context.binding;
				if (!binding || context.transactionState !== 'idle') {
					notifications.warn(localize('nyala.write.idle', "Choose a connected query tab without an open transaction."));
					return;
				}
				const environment = await accessor.get(INyalaWriteService).chooseEnvironment();
				if (!environment || editors.activeEditor !== input || input.isDisposed() || context.binding !== binding || context.transactionState !== 'idle') {
					return;
				}
				message = await transactions.run(context, 'begin', input.getName(), execution.executions, environment);
			} else if (action === 'create' || action === 'undo' || action === 'release') {
				message = await transactions.change(context, { savepoint: action === 'undo' ? 'rollback' : action });
			} else {
				message = await transactions.run(context, action, input.getName(), execution.executions);
			}
			if (message) {
				notifications.warn(message);
			}
		}
	});
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: NYALA_EXPLAIN_COMMAND_ID,
			title: localize2('nyala.query.explain', 'Nyala: Explain Query'),
			icon: Codicon.listTree,
			menu: { id: MenuId.EditorTitle, group: 'navigation', order: 2, when: canExplain },
			f1: true,
		});
	}

	override run(accessor: ServicesAccessor): Promise<void> {
		return runExecutionCommand(accessor, 'explain');
	}
});

registerAction2(NyalaExecuteAction);
registerAction2(NyalaExecuteSelectionAction);
registerAction2(NyalaExecuteScriptAction);
