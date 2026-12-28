/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// N-203 commands and keybindings. The command tests drive the real action handlers against a real
// pane and a fake bridge, so the SQL that reaches the runtime is exactly what the user selected or
// what sits under the cursor. The keybinding test reads the workbench registry: the rule must be
// scoped to query tabs and outrank Monaco's insert-line action, or Ctrl+Enter would type instead of
// run.

import assert from 'assert';
import { DeferredPromise, timeout } from '../../../../../base/common/async.js';
import { Event } from '../../../../../base/common/event.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { KeyCode, KeyMod } from '../../../../../base/common/keyCodes.js';
import { decodeKeybinding } from '../../../../../base/common/keybindings.js';
import { OperatingSystem } from '../../../../../base/common/platform.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { ILanguageService } from '../../../../../editor/common/languages/language.js';
import { Selection } from '../../../../../editor/common/core/selection.js';
import { IEditorOptions as ICodeEditorOptions } from '../../../../../editor/common/config/editorOptions.js';
import { NullLogService } from '../../../../../platform/log/common/log.js';
import { CommandsRegistry } from '../../../../../platform/commands/common/commands.js';
import { ConfirmResult, IConfirmation, IDialogService, IFileDialogService, IPrompt, IPromptResultWithCancel } from '../../../../../platform/dialogs/common/dialogs.js';
import { TestDialogService } from '../../../../../platform/dialogs/test/common/testDialogService.js';
import { KeybindingWeight, KeybindingsRegistry } from '../../../../../platform/keybinding/common/keybindingsRegistry.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { INyalaRuntimeCallResult, INyalaRuntimeState, NyalaRuntimeCommand } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { workbenchInstantiationService, ITestInstantiationService, TestBeforeShutdownEvent, TestLifecycleService } from '../../../../test/browser/workbenchTestServices.js';
import { ILifecycleService, ShutdownReason } from '../../../../services/lifecycle/common/lifecycle.js';
import { IEditorGroup } from '../../../../services/editor/common/editorGroupsService.js';
import { IEditorService } from '../../../../services/editor/common/editorService.js';
import { IVisibleEditorPane } from '../../../../common/editor.js';
import { TestCodeEditor } from '../../../../../editor/test/browser/testCodeEditor.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { mainWindow } from '../../../../../base/browser/window.js';
import { Dimension } from '../../../../../base/browser/dom.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { INyalaConnectionService, INyalaConnectionState, INyalaRuntimeBridge, INyalaCatalog, INyalaConnectionHandle } from '../../connections/common/nyalaConnectionService.js';
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { NyalaQueryContextService } from '../../query/common/nyalaQueryContextService.js';
import { INyalaQueryDocumentService, NyalaQueryDocumentService } from '../../query/common/nyalaQueryDocumentService.js';
import { NyalaQueryEditorInput } from '../../query/common/nyalaQueryEditorInput.js';
import { NyalaQueryEditorPane } from '../../query/browser/nyalaQueryEditorPane.js';
import { NyalaQueryExecutionService, INyalaQueryExecutionService } from '../../query/common/nyalaQueryExecutionService.js';
import { INyalaQueryResultsService } from '../../query/common/nyalaQueryResultsService.js';
import {
	NYALA_ACKNOWLEDGE_TRANSACTION_COMMAND_ID,
	NYALA_BEGIN_TRANSACTION_COMMAND_ID,
	NYALA_COMMIT_TRANSACTION_COMMAND_ID,
	NYALA_EXECUTE_COMMAND_ID,
	NYALA_EXECUTE_SCRIPT_COMMAND_ID,
	NYALA_EXECUTE_SELECTION_COMMAND_ID,
	NYALA_ROLLBACK_TRANSACTION_COMMAND_ID,
} from '../../query/browser/nyalaQueryExecution.contribution.js';
import '../../query/browser/nyalaQuery.contribution.js';

class TestNyalaQueryEditorPane extends NyalaQueryEditorPane {
	protected override createEditorControl(parent: HTMLElement, configuration: ICodeEditorOptions): void {
		this.editorControl = this._register(this.instantiationService.createInstance(TestCodeEditor, parent, configuration, { contributions: [] }));
	}
}

class FakeBridge implements INyalaRuntimeBridge {
	declare readonly _serviceBrand: undefined;
	readonly requests: Array<{ command: NyalaRuntimeCommand; params: any; answer: DeferredPromise<INyalaRuntimeCallResult<any>> }> = [];
	readonly onDidChangeState = Event.None as Event<INyalaRuntimeState>;
	readonly onDidChangeQueryState = Event.None;

	async getState(): Promise<INyalaRuntimeState> {
		return { generation: 1, status: 'ready' };
	}

	call<T>(command: NyalaRuntimeCommand, params: object): Promise<INyalaRuntimeCallResult<T>> {
		const answer = new DeferredPromise<INyalaRuntimeCallResult<any>>();
		this.requests.push({ command, params, answer });
		return answer.p as Promise<INyalaRuntimeCallResult<T>>;
	}
}

class FakeConnectionService implements INyalaConnectionService {
	declare readonly _serviceBrand: undefined;
	readonly onDidChangeConnections = Event.None;
	readonly onDidChangeRuntime = Event.None;
	readonly runtimeState: INyalaRuntimeState = { generation: 1, status: 'ready', supportsTransactions: true, supportsWrites: true };
	rows: INyalaConnectionState[] = [];

	get connections(): readonly INyalaConnectionState[] {
		return this.rows;
	}
	async addProfile(): Promise<string> { throw new Error('unused'); }
	async restoreProfiles(): Promise<void> { }
	async refreshRuntime(): Promise<INyalaRuntimeState> { return this.runtimeState; }
	async connect(): Promise<void> { }
	async disconnect(): Promise<void> { }
	async refresh(): Promise<void> { }
	catalog(): INyalaCatalog | undefined { return undefined; }
	async listObjects(): Promise<never> { throw new Error('unused'); }
	async describe(): Promise<never> { throw new Error('unused'); }
}

function connectedRow(profileId: string, sessionId: string): INyalaConnectionState {
	const handle: INyalaConnectionHandle = { profileId, sessionId, sessionGeneration: 1, runtimeGeneration: 1 };
	return { profile: { profileId, displayName: `${profileId}.sqlite`, target: { driver: 'sqlite', path: `/tmp/${profileId}.sqlite`, readOnly: true } }, status: 'connected', handle };
}

suite('Nyala query execution commands', () => {

	const store = ensureNoDisposablesAreLeakedInTestSuite();

	let bridge: FakeBridge;
	let connections: FakeConnectionService;
	let contextService: NyalaQueryContextService;
	let documentService: NyalaQueryDocumentService;
	let executionService: NyalaQueryExecutionService;
	let instantiationService: ITestInstantiationService;
	let notifications: string[];
	let button: number;
	let prompts: string[];
	let scripts: { queryId: string; sql: string; continueOnError: boolean }[];

	setup(() => {
		bridge = new FakeBridge();
		connections = new FakeConnectionService();
		contextService = store.add(new NyalaQueryContextService(connections, new NullLogService(), bridge));
		instantiationService = workbenchInstantiationService(undefined, store);
		instantiationService.stub(INyalaConnectionService, connections);
		instantiationService.stub(INyalaQueryContextService, contextService);
		instantiationService.stub(INyalaRuntimeBridge, bridge);
		const languageService = instantiationService.invokeFunction(accessor => accessor.get(ILanguageService));
		store.add(languageService.registerLanguage({ id: 'sql' }));
		notifications = [];
		instantiationService.stub(INotificationService, new class extends mock<INotificationService>() {
			override info(message: unknown): void { notifications.push(String(message)); }
			override warn(message: unknown): void { notifications.push(String(message)); }
		}());
		button = 0;
		prompts = [];
		instantiationService.stub(IDialogService, new class extends TestDialogService {
			override async prompt<T>(prompt: IPrompt<T>): Promise<IPromptResultWithCancel<T>> {
				const choice = prompt.buttons?.[button];
				assert.ok(choice);
				prompts.push(`${prompt.message} ${prompt.detail} ${choice.label}`);
				return { result: await choice.run({}) };
			}
		}());
		executionService = store.add(new NyalaQueryExecutionService(bridge, contextService, connections, new NullLogService()));
		instantiationService.stub(INyalaQueryExecutionService, executionService);
		scripts = [];
		instantiationService.stub(INyalaQueryResultsService, new class extends mock<INyalaQueryResultsService>() {
			override async runScript(queryId: string, sql: string, continueOnError: boolean) {
				scripts.push({ queryId, sql, continueOnError });
				return undefined;
			}
		}());
		documentService = store.add(instantiationService.createInstance(NyalaQueryDocumentService));
		instantiationService.stub(INyalaQueryDocumentService, documentService);
	});

	function createPane(): { pane: TestNyalaQueryEditorPane; container: HTMLElement } {
		const group = new class extends mock<IEditorGroup>() {
			override windowId = mainWindow.vscodeWindowId;
			override isPinned() { return false; }
			override isSticky() { return false; }
			override ariaLabel = 'Editor group';
		}();
		const pane = store.add(instantiationService.createInstance(TestNyalaQueryEditorPane, group));
		const container = document.createElement('div');
		mainWindow.document.body.appendChild(container);
		store.add(toDisposable(() => container.remove()));
		pane.create(container);
		pane.layout(new Dimension(800, 600));
		return { pane, container };
	}

	async function openTab(queryId: string, text: string, bind = true) {
		if (bind) {
			connections.rows = [connectedRow('p_a', 's_a')];
		}
		const input = store.add(instantiationService.createInstance(NyalaQueryEditorInput, queryId, undefined));
		if (bind) {
			const result = await contextService.bind(input.getContext(), 'p_a');
			assert.strictEqual(result.ok, true);
		}
		input.getModel().setValue(text);
		const { pane, container } = createPane();
		await pane.setInput(input, undefined, {}, CancellationToken.None);
		instantiationService.stub(IEditorService, new class extends mock<IEditorService>() {
			override readonly activeEditor = input;
			override get activeEditorPane(): IVisibleEditorPane | undefined { return pane as unknown as IVisibleEditorPane; }
		}());
		return { input, pane, container };
	}

	/**
	 * Starts a command without waiting for it. The function is deliberately not `async`: an async
	 * function returning a promise would adopt it, and the test would wait for the very request it
	 * still has to answer.
	 */
	function startCommand(commandId: string): Promise<void> {
		const handler = CommandsRegistry.getCommand(commandId)?.handler;
		assert.ok(handler, commandId);
		return instantiationService.invokeFunction(accessor => handler!(accessor)) as unknown as Promise<void>;
	}

	/** Runs a command that is expected to finish without a runtime request. */
	async function runCommand(commandId: string): Promise<void> {
		await startCommand(commandId);
	}

	/** Waits (in microtasks only) until the command has registered its execute request. */
	async function flushUntilExecuteRequest(): Promise<void> {
		for (let index = 0; index < 20; index++) {
			await Promise.resolve();
			if (bridge.requests.some(entry => entry.command === NyalaRuntimeCommand.QueryExecute)) {
				return;
			}
		}
	}

	function executeRequests(): Array<{ sql: string; mode: string }> {
		return bridge.requests.filter(request => request.command === NyalaRuntimeCommand.QueryExecute).map(request => request.params);
	}

	function answerExecute(executionId = 'ex_1'): void {
		const request = bridge.requests.filter(entry => entry.command === NyalaRuntimeCommand.QueryExecute).pop();
		assert.ok(request, 'an execute request was registered');
		request!.answer.complete({ ok: true, runtimeGeneration: 1, result: { executionId, state: 'queued', sequence: 1 } });
	}

	async function shutdown(reason: ShutdownReason): Promise<boolean | undefined> {
		const lifecycle = instantiationService.invokeFunction(accessor => accessor.get(ILifecycleService));
		assert.ok(lifecycle instanceof TestLifecycleService);
		const event = new TestBeforeShutdownEvent();
		event.reason = reason;
		lifecycle.fireBeforeShutdown(event);
		return event.value;
	}

	test('a clean query is protected even before it gets an execution ID, and consent alone never cancels it', async () => {
		const { input } = await openTab('q_1', 'SELECT 12345;');
		input.markSaved();
		const pending = startCommand(NYALA_EXECUTE_COMMAND_ID);
		await flushUntilExecuteRequest();
		const editors = [{ editor: input, groupId: 1 }];
		assert.strictEqual(input.closeHandler.showConfirm(), true);
		assert.strictEqual(await input.closeHandler.confirm(editors), ConfirmResult.CANCEL);
		assert.strictEqual(await shutdown(ShutdownReason.RELOAD), true);
		assert.match(prompts[0], /Keep Running/);
		button = 1;
		assert.strictEqual(await input.closeHandler.confirm(editors), ConfirmResult.DONT_SAVE);
		assert.strictEqual(await shutdown(ShutdownReason.RELOAD), false);
		assert.match(prompts[3], /Stop and Reload/);
		assert.doesNotMatch(prompts.join(' '), /12345|p_a|s_a|q_1|sqlite/);
		answerExecute();
		await pending;
		assert.deepStrictEqual(bridge.requests.map(r => r.command), [NyalaRuntimeCommand.QueryExecute]);
	});

	test('window confirmation counts active runs once and ignores finished results and other tabs on single close', async () => {
		const { input: a } = await openTab('q_a', 'SELECT 1;');
		a.markSaved();
		const { input: b } = await openTab('q_b', 'SELECT 2;');
		b.markSaved();
		for (const tab of [a, b]) {
			const pending = executionService.execute(tab.queryId, 'SELECT 1;', 'statement');
			await Promise.resolve();
			answerExecute(tab.queryId);
			await pending;
		}
		const first = executionService.getExecution(a.queryId)!;
		const second = executionService.getExecution(b.queryId)!;
		first.state = 'streaming';
		second.state = 'cancel_requested';
		assert.strictEqual(await shutdown(ShutdownReason.QUIT), true);
		assert.strictEqual(prompts.length, 1);
		assert.match(prompts[0], /2 SQL queries/);
		first.state = 'completed';
		first.resultIds.push('result');
		assert.strictEqual(a.closeHandler.showConfirm(), false);
		for (const reason of [ShutdownReason.LOAD, ShutdownReason.CLOSE]) {
			assert.strictEqual(await shutdown(reason), true);
		}
		second.state = 'unknown';
		assert.strictEqual(await shutdown(ShutdownReason.CLOSE), false);
		assert.strictEqual(prompts.length, 3);
	});

	test('cancelling save after exit consent keeps the same running query and asks again on retry', async () => {
		const { input } = await openTab('q_1', 'SELECT 1;');
		const pending = startCommand(NYALA_EXECUTE_COMMAND_ID);
		await flushUntilExecuteRequest();
		answerExecute();
		await pending;
		const record = executionService.getExecution(input.queryId)!;
		record.state = 'running';
		button = 1;
		const dialogs = instantiationService.invokeFunction(accessor => accessor.get(IFileDialogService));
		dialogs.showSaveConfirm = async () => ConfirmResult.CANCEL;
		assert.strictEqual(await shutdown(ShutdownReason.CLOSE), true);
		assert.ok(input.isDirty());
		button = 0;
		assert.strictEqual(await shutdown(ShutdownReason.CLOSE), true);
		assert.strictEqual(prompts.length, 2);
		assert.strictEqual(executionService.getExecution(input.queryId), record);
		assert.strictEqual(bridge.requests.length, 1);
	});

	test('Close All deduplicates splits and only skips the immediate group recheck for an approved run', async () => {
		const { input } = await openTab('q_1', 'SELECT 1;');
		const split = store.add(instantiationService.createInstance(NyalaQueryEditorInput, input.queryId, undefined));
		const pending = startCommand(NYALA_EXECUTE_COMMAND_ID);
		await flushUntilExecuteRequest();
		answerExecute();
		await pending;
		const other = store.add(instantiationService.createInstance(NyalaQueryEditorInput, 'q_2', undefined));
		other.getModel().setValue('SELECT 2;');
		const editors = [input, split, other].map((editor, groupId) => ({ editor, groupId }));
		const dialogs = instantiationService.invokeFunction(accessor => accessor.get(IFileDialogService));
		dialogs.showSaveConfirm = async names => {
			assert.deepStrictEqual(names, [input.getName(), other.getName()]);
			return ConfirmResult.DONT_SAVE;
		};
		button = 1;
		assert.strictEqual(await input.closeHandler.confirm(editors), ConfirmResult.DONT_SAVE);
		assert.strictEqual(prompts.length, 1);
		assert.match(prompts[0], /A SQL query is still running/);
		await input.revert(0);
		await other.revert(2);
		assert.strictEqual(input.closeHandler.showConfirm(), false);
		assert.strictEqual(input.closeHandler.showConfirm(), true);
		assert.strictEqual(await input.closeHandler.confirm(editors), ConfirmResult.DONT_SAVE);
		await timeout(0);
		assert.strictEqual(input.closeHandler.showConfirm(), true);
		assert.strictEqual(bridge.requests.length, 1);
	});

	test('saving an idle tab on close cannot discard a query started during the write', async () => {
		const { input } = await openTab('q_1', 'SELECT 1;');
		const dialogs = instantiationService.invokeFunction(accessor => accessor.get(IFileDialogService));
		dialogs.showSaveConfirm = async () => ConfirmResult.SAVE;
		documentService.save = async document => {
			const pending = executionService.execute(input.queryId, 'SELECT 1;', 'statement');
			await Promise.resolve();
			answerExecute('during-save');
			await pending;
			document.markSaved();
			return true;
		};
		assert.strictEqual(await input.closeHandler.confirm([{ editor: input, groupId: 1 }]), ConfirmResult.CANCEL);
		assert.strictEqual(input.isDirty(), false);
		assert.strictEqual(executionService.getExecution(input.queryId)?.executionId, 'during-save');
		assert.strictEqual(input.closeHandler.showConfirm(), true);
	});

	test('saving a running query cannot authorize closing a replacement execution', async () => {
		const { input } = await openTab('q_1', 'SELECT 1;');
		const run = async (id: string) => {
			const pending = executionService.execute(input.queryId, 'SELECT 1;', 'statement');
			await Promise.resolve();
			answerExecute(id);
			await pending;
		};
		await run('first');
		button = 1;
		const dialogs = instantiationService.invokeFunction(accessor => accessor.get(IFileDialogService));
		dialogs.showSaveConfirm = async () => ConfirmResult.SAVE;
		documentService.save = async document => {
			executionService.getExecution(input.queryId)!.state = 'completed';
			await run('second');
			document.markSaved();
			return true;
		};
		assert.strictEqual(await input.closeHandler.confirm([{ editor: input, groupId: 1 }]), ConfirmResult.CANCEL);
		assert.strictEqual(executionService.getExecution(input.queryId)?.executionId, 'second');
		assert.strictEqual(input.closeHandler.showConfirm(), true);
	});

	test('DML requires a separate checked confirmation and pending writes block closing even a saved tab', async () => {
		const sql = 'DELETE FROM t WHERE id = 1;';
		const { input } = await openTab('q_writer', sql);
		input.markSaved();
		const context = input.getContext();
		const begin = contextService.transactions.run(context, 'begin', 'Writer', [], 'test');
		bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_writer', state: 'active' } });
		await begin;
		assert.strictEqual(input.closeHandler.showConfirm(), true);
		assert.strictEqual(await input.closeHandler.confirm([{ editor: input, groupId: 1 }]), ConfirmResult.CANCEL);
		assert.strictEqual(await shutdown(ShutdownReason.QUIT), true);
		let confirmed = true;
		let checkboxChecked = false;
		instantiationService.stub(IDialogService, new class extends TestDialogService {
			override async confirm(options: IConfirmation) {
				assert.strictEqual(options.checkbox?.checked, false);
				assert.ok(options.cancelButton);
				assert.ok(typeof options.detail === 'string' && options.detail.includes('DELETE FROM t WHERE id = 1'));
				return { confirmed, checkboxChecked };
			}
		}());
		await runCommand('nyala.query.executeDml');
		confirmed = false;
		checkboxChecked = true;
		await runCommand('nyala.query.executeDml');
		assert.strictEqual(bridge.requests.length, 1);
		confirmed = true;
		const pending = startCommand('nyala.query.executeDml');
		for (let count = 0; count < 20 && bridge.requests.length < 2; count++) {
			await Promise.resolve();
		}
		assert.strictEqual(bridge.requests.at(-1)!.command, NyalaRuntimeCommand.WriteApply);
		bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_writer', statementCount: 1, affectedRows: 1 } });
		await pending;
		assert.strictEqual(context.transaction?.write?.affectedRows, 1);
		const rollback = startCommand(NYALA_ROLLBACK_TRANSACTION_COMMAND_ID);
		bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_writer', state: 'rolledBack' } });
		await rollback;
		assert.strictEqual(input.closeHandler.showConfirm(), false);
	});

	test('transaction commands expose the owner and connection, then distinguish rollback from uncertain commit', async () => {
		const { input, container } = await openTab('q_transaction', 'SELECT 1;');
		const badge = container.querySelector<HTMLElement>('.nyala-query-transaction')!;
		const begin = async () => {
			const pending = startCommand(NYALA_BEGIN_TRANSACTION_COMMAND_ID);
			assert.strictEqual(badge.dataset.state, 'beginning');
			assert.strictEqual(await shutdown(ShutdownReason.QUIT), true);
			assert.strictEqual(prompts.length, 0);
			bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_a', state: 'active' } });
			await pending;
		};
		await begin();
		assert.deepStrictEqual([badge.hidden, badge.dataset.state, badge.textContent?.includes(input.getName()),
		container.querySelector('.nyala-query-status-label')?.textContent], [false, 'active', true, 'p_a.sqlite']);
		await runCommand(NYALA_EXECUTE_SCRIPT_COMMAND_ID);
		assert.match(notifications.at(-1)!, /one read-only statement/);
		const rollback = startCommand(NYALA_ROLLBACK_TRANSACTION_COMMAND_ID);
		assert.strictEqual(badge.dataset.state, 'rolling-back');
		bridge.requests.at(-1)!.answer.complete({ ok: true, runtimeGeneration: 1, result: { transactionId: 'tx_a', state: 'rolledBack' } });
		await rollback;
		assert.ok(badge.hidden);
		await begin();
		const commit = startCommand(NYALA_COMMIT_TRANSACTION_COMMAND_ID);
		assert.strictEqual(badge.dataset.state, 'committing');
		bridge.requests.at(-1)!.answer.error(new Error('IPC was closed'));
		await commit;
		assert.strictEqual(badge.dataset.state, 'unknown');
		assert.match(notifications.at(-1)!, /Commit outcome unknown/);
		await runCommand(NYALA_ACKNOWLEDGE_TRANSACTION_COMMAND_ID);
		assert.strictEqual(badge.dataset.state, 'idle');
		assert.strictEqual(bridge.requests.length, 4);
	});

	test('MySQL routes scripts to the queue and chooses a single statement with its own quoting rules', async () => {
		const sql = 'SELECT `a;b` FROM `db`.`items` # ;\n;';
		const { input, pane } = await openTab('q_mysql', 'SELECT 1;\n' + sql);
		const context = input.getContext();
		context.bind({ ...context.binding!, driver: 'mysql' }, { readOnly: true });
		await runCommand(NYALA_EXECUTE_SCRIPT_COMMAND_ID);
		assert.strictEqual(executeRequests().length, 0);
		assert.deepStrictEqual(scripts, [{ queryId: input.queryId, sql: 'SELECT 1;\n' + sql, continueOnError: false }]);
		pane.getControl()!.setPosition({ lineNumber: 2, column: 5 });
		const running = startCommand(NYALA_EXECUTE_COMMAND_ID);
		await flushUntilExecuteRequest();
		answerExecute();
		await running;
		assert.deepStrictEqual(executeRequests().map(request => request.sql), [sql]);
	});

	test('Ctrl/Cmd+Enter runs the statement under the cursor, not the whole document', async () => {
		const { pane } = await openTab('q_1', 'SELECT 1;\nSELECT 2;');
		pane.getControl()!.setPosition({ lineNumber: 2, column: 1 });

		const running = startCommand(NYALA_EXECUTE_COMMAND_ID);
		await flushUntilExecuteRequest();
		answerExecute();
		await running;

		assert.deepStrictEqual(executeRequests(), [{ sessionId: 's_a', sessionGeneration: 1, sql: 'SELECT 2;', mode: 'statement', timeoutMs: 30000, maxInitialRows: 200 }]);
	});

	test('with a selection, Ctrl/Cmd+Enter runs the selection in selection mode', async () => {
		const { pane } = await openTab('q_1', 'SELECT 1;\nSELECT 2;');
		pane.getControl()!.setSelection(new Selection(1, 1, 1, 10));

		const running = startCommand(NYALA_EXECUTE_COMMAND_ID);
		await flushUntilExecuteRequest();
		answerExecute();
		await running;

		assert.deepStrictEqual(executeRequests().map(request => ({ sql: request.sql, mode: request.mode })), [{ sql: 'SELECT 1;', mode: 'selection' }]);
	});

	test('a whitespace-only selection never falls back to the statement under the cursor', async () => {
		const { pane } = await openTab('q_1', ['DELETE FROM t;', '   ', ''].join(String.fromCharCode(10)));
		// The user selects the blank line after the DELETE and presses Ctrl+Enter.
		pane.getControl()!.setSelection(new Selection(2, 1, 2, 3));

		await runCommand(NYALA_EXECUTE_COMMAND_ID);

		assert.deepStrictEqual({
			requests: executeRequests().length,
			messages: notifications.map(message => /no SQL/i.test(message)),
		}, { requests: 0, messages: [true] }, 'a blank selection must not become DELETE');
	});

	test('a comment-only selection is refused instead of executing the statement below it', async () => {
		const { pane } = await openTab('q_1', ['DELETE FROM t;', '-- nothing to run', ''].join(String.fromCharCode(10)));
		pane.getControl()!.setSelection(new Selection(2, 1, 2, 18));

		await runCommand(NYALA_EXECUTE_COMMAND_ID);

		assert.deepStrictEqual({ requests: executeRequests().length, messages: notifications.map(message => /no SQL/i.test(message)) }, { requests: 0, messages: [true] });
	});

	test('a selection with more than one statement is refused with a pointer to Execute Script', async () => {
		const { pane } = await openTab('q_1', 'SELECT 1;\nSELECT 2;');
		pane.getControl()!.setSelection(new Selection(1, 1, 2, 10));

		await runCommand(NYALA_EXECUTE_COMMAND_ID);
		await runCommand(NYALA_EXECUTE_SELECTION_COMMAND_ID);

		assert.deepStrictEqual({ requests: executeRequests().length, messages: notifications.map(message => /Execute Script/.test(message)) }, {
			requests: 0,
			messages: [true, true],
		});
	});

	test('script actions keep the chosen source range, policy and query tab', async () => {
		const { pane } = await openTab('q_1', 'SELECT 1;\nSELECT 2;');
		pane.getControl()!.setPosition({ lineNumber: 1, column: 1 });

		await runCommand(NYALA_EXECUTE_SCRIPT_COMMAND_ID);
		pane.getControl()!.setSelection({ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 10 });
		await runCommand('nyala.query.continueSelectedScript');
		assert.deepStrictEqual(scripts.map(({ sql, continueOnError }) => ({ sql, continueOnError })), [
			{ sql: 'SELECT 1;\nSELECT 2;', continueOnError: false },
			{ sql: 'SELECT 2;', continueOnError: true }
		]);
		assert.strictEqual(scripts[0].queryId, scripts[1].queryId);
		assert.strictEqual(executeRequests().length, 0);
	});

	test('an unbound tab reports a readable error and never reaches the runtime', async () => {
		await openTab('q_unbound', 'SELECT 1;', false);

		await runCommand(NYALA_EXECUTE_COMMAND_ID);

		assert.deepStrictEqual({ requests: executeRequests().length, messages: notifications.length }, { requests: 0, messages: 1 });
	});

	test('a second run of the same query is refused with a readable message', async () => {
		const { pane } = await openTab('q_1', 'SELECT 1;');
		pane.getControl()!.setPosition({ lineNumber: 1, column: 1 });
		const first = startCommand(NYALA_EXECUTE_COMMAND_ID);
		await flushUntilExecuteRequest();
		answerExecute();
		await first;

		await runCommand(NYALA_EXECUTE_COMMAND_ID);

		assert.deepStrictEqual({ requests: executeRequests().length, messages: notifications.length }, { requests: 1, messages: 1 });
	});

	test('the execute command is bound to Ctrl/Cmd+Enter only in query tabs and outranks the editor action', () => {
		const rules = KeybindingsRegistry.getDefaultKeybindingsForOS(OperatingSystem.Linux).filter(rule => rule.command === NYALA_EXECUTE_COMMAND_ID);
		const rule = rules.find(entry => entry.keybinding?.equals(decodeKeybinding(KeyMod.CtrlCmd | KeyCode.Enter, OperatingSystem.Linux)!));

		assert.ok(rule, 'the execute command has a default Ctrl+Enter binding');
		assert.strictEqual(rule!.weight1, KeybindingWeight.WorkbenchContrib);
		assert.deepStrictEqual(rule!.when?.serialize(), 'editorTextFocus && resourceScheme == \'nyala-query\'');
		// Monaco's insert-line action runs at EditorContrib (100); a lower weight here would make
		// Ctrl+Enter insert a line instead of executing.
		assert.ok(rule!.weight1 > KeybindingWeight.EditorContrib);
	});

	test('the script command uses Shift+Ctrl/Cmd+Enter and the selection command has no default key', () => {
		const script = KeybindingsRegistry.getDefaultKeybindingsForOS(OperatingSystem.Linux).find(rule => rule.command === NYALA_EXECUTE_SCRIPT_COMMAND_ID);
		const selection = KeybindingsRegistry.getDefaultKeybindingsForOS(OperatingSystem.Linux).filter(rule => rule.command === NYALA_EXECUTE_SELECTION_COMMAND_ID);

		assert.ok(script?.keybinding?.equals(decodeKeybinding(KeyMod.Shift | KeyMod.CtrlCmd | KeyCode.Enter, OperatingSystem.Linux)!));
		assert.strictEqual(selection.length, 0);
	});
});
