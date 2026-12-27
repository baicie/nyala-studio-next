/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { assistantCodexCommand, parseAssistantProposal, reviewAssistantEvidence, usesAssistantTables } from '../../query/common/nyalaAssistant.js';
import type { INyalaAssistantTable } from '../../query/common/nyalaAssistantEvidence.js';
import type { INyalaExecutionRecord } from '../../query/common/nyalaQueryExecution.js';
import type { INyalaQueryResultsState } from '../../query/common/nyalaQueryResultsService.js';

suite('Nyala assistant review boundary', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const binding = { driver: 'postgresql', profileId: 'private-profile', profileName: 'private-name', sessionId: 'private-session', sessionGeneration: 2, runtimeGeneration: 3 } as const;
	const table: INyalaAssistantTable = {
		name: 'orders', columns: [{ name: 'status', nativeType: 'text', nullable: false }], indexes: [], omittedColumns: 0
	};
	const record: INyalaExecutionRecord = {
		requestId: 'private-request', executionId: 'private-execution', resultIds: ['private-result'], state: 'completed', abandoned: false, sequence: 1, stateEpoch: 1,
		snapshot: { ...binding, queryId: 'private-tab', sql: 'SELECT * FROM orders WHERE status = \'private-literal\'', readOnly: true, mode: 'statement', startedAt: 1 }
	};
	const results: INyalaQueryResultsState = {
		phase: 'ready', queryId: record.snapshot.queryId, resultId: record.resultIds[0], connectionName: binding.profileName,
		columns: [{ ordinal: 0, name: 'private-column', nativeType: 'private-type' }], rows: [[{ type: 'string', value: 'private-cell' }]],
		hasMore: false, rowOffset: 0, rowCountEstimate: undefined, canCancel: false, message: 'private-message', elapsedMs: 7, resultIndex: 1, resultCount: 1
	};
	const input = {
		binding, record, results, tables: [table], queryId: record.snapshot.queryId, target: 'mysql', question: '  Describe status  ', sql: 'SELECT \'private-editor\''
	} as const;
	const explain = {
		...input, task: 'optimize',
		record: { ...record, snapshot: { ...record.snapshot, mode: 'explain' } },
		results: {
			...results, isExplain: true,
			rows: [[{ type: 'string', value: JSON.stringify([{ Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', Filter: 'private-predicate' } }]) }]]
		}
	} as const;
	const id = '601b7027-3738-46a7-bf83-c10c62f7b1f9';
	const draft = { version: 1, id, summary: 'Review the draft.', risks: 'Check permissions.', citations: ['E1'], sql: 'SELECT status FROM orders;' };

	for (const task of ['generate', 'schema'] as const) {
		test(task + ' shares only the chosen table and the trimmed question', () => {
			assert.ok(usesAssistantTables(task));
			const { request } = reviewAssistantEvidence({ ...input, task });
			assert.deepStrictEqual(request, {
				task, question: 'Describe status', dialect: 'postgresql',
				evidence: [
					{ id: 'E1', kind: 'schema', text: 'Table orders. Secondary indexes are unverified. A question mark indicates a withheld type.' },
					{ id: 'E2', kind: 'schema', text: 'status text NOT NULL' }
				]
			});
			for (const invalid of [{ question: ' ' }, { question: '字'.repeat(667) }, { question: 'x\u202ey' }, { tables: [] }, { tables: [table, table, table, table] }]) {
				assert.throws(() => reviewAssistantEvidence({ ...input, task, ...invalid }));
			}
		});
	}

	test('translate sends only one redacted editor statement and a distinct dialect', () => {
		const task = 'translate';
		assert.ok(!usesAssistantTables(task));
		assert.deepStrictEqual(reviewAssistantEvidence({ ...input, task, question: '' }).request, {
			task, dialect: 'postgresql', target: 'mysql', question: '', evidence: [{ id: 'E1', kind: 'sql', text: 'SELECT ?' }]
		});
		assert.throws(() => reviewAssistantEvidence({ ...input, task, target: 'postgresql' }));
		assert.throws(() => reviewAssistantEvidence({ ...input, task, sql: 'SELECT 1; SELECT 2' }));
	});

	test('optimize uses the executed statement and keeps raw predicates and baseline out of the grant', () => {
		assert.ok(usesAssistantTables('optimize'));
		const { request, analysis } = reviewAssistantEvidence(explain);
		assert.ok(analysis);
		assert.strictEqual(request.evidence.find(e => e.kind === 'sql')?.text, 'SELECT * FROM orders WHERE status = ?');
		assert.ok(request.evidence.some(e => e.kind === 'plan' && e.text.includes('Seq Scan')));
		assert.deepStrictEqual(request.evidence.map(e => e.id), request.evidence.map((_, n) => 'E' + (n + 1)));
		assert.doesNotMatch(JSON.stringify(request), /private|target|indexSql/);
		const comparison = reviewAssistantEvidence({ ...explain, baseline: analysis });
		assert.ok(comparison.comparison?.length);
		assert.deepStrictEqual(comparison.request, request);
		assert.throws(() => reviewAssistantEvidence({ ...explain, results: { ...explain.results, hasMore: true } }));
	});

	test('results and error disclose just the sample statistics or the closed diagnostic', () => {
		const failed: INyalaExecutionRecord = {
			...record, state: 'failed', error: { code: -32006, message: 'private-failure', data: { kind: 'SQL_SYNTAX', retryable: false, safeDetail: 'private-detail' } }
		};
		for (const task of ['results', 'error'] as const) {
			assert.ok(!usesAssistantTables(task));
			const { request } = reviewAssistantEvidence({ ...input, task, record: task === 'error' ? failed : record });
			assert.ok(request.evidence.every(e => e.kind === (task === 'results' ? 'result' : 'error')));
			assert.match(request.evidence[0].text, task === 'results' ? /Sampled 1 rows/ : /SQL_SYNTAX/);
			assert.doesNotMatch(JSON.stringify(request), /private|orders|target/);
			assert.throws(() => reviewAssistantEvidence({ ...input, task, record: task === 'error' ? record : failed }));
		}
	});

	test('stale sessions, wrong tabs, transactions and unowned results cannot authorize an execution', () => {
		const task = 'results';
		for (const mismatch of [{ profileId: 'other' }, { sessionId: 'other' }, { runtimeGeneration: 4 }, { sessionGeneration: 3 }, { driver: 'mysql' as const }]) {
			assert.throws(() => reviewAssistantEvidence({ ...input, task, binding: { ...binding, ...mismatch } }));
		}
		for (const invalid of [
			{ queryId: 'other' }, { results: { ...results, queryId: 'other' } }, { results: { ...results, resultId: 'other' } },
			{ record: { ...record, abandoned: true } }, { record: { ...record, state: 'running' as const } },
			{ record: { ...record, snapshot: { ...record.snapshot, transactionId: 'active' } } }
		]) {
			assert.throws(() => reviewAssistantEvidence({ ...input, task, ...invalid }));
		}
	});

	test('a proposal must match this grant, cite available evidence and fit the UTF-8 and wire limits', () => {
		const { request } = reviewAssistantEvidence({ ...input, task: 'generate' });
		const parse = (fields: object) => parseAssistantProposal(JSON.stringify({ ...draft, ...fields }), id, request);
		assert.deepStrictEqual(parse({}), { summary: draft.summary, risks: draft.risks, citations: ['E1'], sql: draft.sql });
		for (const invalid of [
			{ id: 'other' }, { version: 2 }, { execute: true }, { path: 'elsewhere' }, { citations: undefined }, { citations: [] },
			{ citations: ['E1', 'E1'] }, { citations: ['E3'] }, { citations: [1] }, { summary: ' ' }, { summary: '字'.repeat(1366) },
			{ risks: 'x'.repeat(2049) }, { risks: 'risk\u2066' }, { sql: undefined }, { sql: null }, { sql: 'x'.repeat(16385) }
		]) {
			assert.strictEqual(parse(invalid), undefined);
		}
		assert.strictEqual(parseAssistantProposal('{', id, request), undefined);
		assert.strictEqual(parseAssistantProposal(JSON.stringify(draft) + ' '.repeat(32768), id, request), undefined);
	});

	test('optimization requires both plan and schema citations and translation requires a draft', () => {
		const request = reviewAssistantEvidence(explain).request;
		const plan = request.evidence.find(e => e.kind === 'plan');
		const schema = request.evidence.find(e => e.kind === 'schema');
		assert.ok(plan && schema);
		const reply = (citations: string[]) => JSON.stringify({ ...draft, sql: undefined, citations });
		assert.strictEqual(parseAssistantProposal(reply([schema.id]), id, request), undefined);
		assert.strictEqual(parseAssistantProposal(reply([plan.id]), id, request), undefined);
		assert.ok(parseAssistantProposal(reply([plan.id, schema.id]), id, request));
		assert.strictEqual(parseAssistantProposal(reply(['E1']), id, reviewAssistantEvidence({ ...input, task: 'translate' }).request), undefined);
	});

	for (const windows of [false, true]) {
		test((windows ? 'PowerShell' : 'POSIX') + ' commands reject control characters and unsafe delimiters', () => {
			const rejected = ['\n', '\r', '\0', ...(windows ? ['\u2018', '\u2019', '\u201a', '\u201b'] : [])];
			for (const delimiter of rejected) {
				const unsafe = 'path' + delimiter + '; echo marker';
				assert.throws(() => assistantCodexCommand(unsafe, 'work', 'request.json', windows));
				assert.throws(() => assistantCodexCommand('runtime', unsafe, 'request.json', windows));
				assert.throws(() => assistantCodexCommand('runtime', 'work', unsafe, windows));
			}
		});

		test((windows ? 'PowerShell' : 'POSIX') + ' paths with quotes and shell syntax stay inside their arguments', () => {
			const root = windows ? 'C:\\O\'Brien & Sons\\$(echo marker)' : '/Users/O\'Brien; $(echo marker)';
			const directory = root + (windows ? '\\work dir' : '/work dir');
			const runtime = root + (windows ? '\\Nyala Studio\\nyala-runtime.exe' : '/Nyala Studio/nyala-runtime');
			const snapshot = directory + (windows ? '\\request.json' : '/request.json');
			const command = assistantCodexCommand(runtime, directory, snapshot, windows);
			assert.match(command, /^codex exec .*--sandbox read-only .*--disable shell_tool .*--disable unified_exec /);
			const pattern = windows ? / -C '((?:[^']|'')*)' -c '((?:[^']|'')*)' '[^']+'$/ : / -C '((?:[^']|'\\'')*)' -c '((?:[^']|'\\'')*)' '[^']+'$/;
			const match = pattern.exec(command);
			assert.ok(match, 'No unquoted argument or trailing command');
			const unquote = (text: string) => text.replaceAll(windows ? '\'\'' : '\'\\\'\'', '\'');
			assert.strictEqual(unquote(match[1]), directory);
			assert.strictEqual(unquote(match[2]), 'mcp_servers.nyala={command=' + JSON.stringify(runtime) + ',args=["mcp","--snapshot",' + JSON.stringify(snapshot) + '],required=true}');
		});
	}
});
