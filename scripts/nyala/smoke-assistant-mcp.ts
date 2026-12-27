/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// Exercise the installed sidecar over stdio with synthetic evidence. No database, Codex or model required.
// Usage: node --experimental-strip-types scripts/nyala/smoke-assistant-mcp.ts [--runtime <binary>]

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { runtime: { type: 'string' } } });
const target = process.env.CARGO_TARGET_DIR ?? resolve(import.meta.dirname, '../../rust/target');
const runtime = resolve(values.runtime ?? join(target, 'debug', process.platform === 'win32' ? 'nyala-runtime.exe' : 'nyala-runtime'));
const protocolVersion = '2025-11-25';
const read = 'nyala_read_snapshot';
const propose = 'nyala_propose';

interface IScenario {
	readonly task: string;
	readonly dialect: string;
	readonly target?: string;
	readonly evidence: readonly { kind: string; text: string }[];
	readonly summary: string;
	readonly sql?: string;
}

const schema = { kind: 'schema', text: 'orders(id, status)' };
const cases: IScenario[] = [
	{
		task: 'optimize', dialect: 'postgresql', evidence: [schema, { kind: 'plan', text: 'Seq Scan on orders, filter status' }],
		summary: 'Review a candidate index on status.', sql: 'CREATE INDEX orders_status ON orders(status);'
	},
	{
		task: 'generate', dialect: 'sqlite', evidence: [schema],
		summary: 'List order identifiers.', sql: 'SELECT id FROM orders;'
	},
	{
		task: 'schema', dialect: 'mysql', evidence: [schema],
		summary: 'Orders have an identifier and a status.'
	},
	{
		task: 'results', dialect: 'sqlite', evidence: [{ kind: 'result', text: 'open_count = 3' }],
		summary: 'The sample contains three open orders.'
	},
	{
		task: 'error', dialect: 'postgresql', evidence: [schema, { kind: 'error', text: 'column state does not exist' }],
		summary: 'Check the reference to state against status.'
	},
	{
		task: 'translate', dialect: 'mysql', target: 'postgresql', evidence: [{ kind: 'sql', text: 'SELECT `id` FROM orders;' }],
		summary: 'Quote the identifier for PostgreSQL.', sql: 'SELECT "id" FROM orders;'
	}
];

async function exercise(root: string, scenario: IScenario, revoke = false): Promise<void> {
	const { task, dialect, target, summary, sql } = scenario;
	const id = randomUUID();
	const evidence = scenario.evidence.map((item, index) => ({ ...item, id: `E${index + 1}` }));
	const request = { version: 1, id, expiresAt: Date.now() + 900_000, task, dialect, ...(target && { target }), question: 'Review the supplied sample.', evidence };
	const draft = { id, summary, citations: evidence.map(item => item.id), ...(sql && { sql }), risks: 'Review using representative data.' };
	const directory = join(root, id);
	const path = join(directory, 'request.json');
	mkdirSync(directory, { mode: 0o700 });
	writeFileSync(path, JSON.stringify(request), { flag: 'wx', mode: 0o600 });

	const child = spawn(runtime, ['mcp', '--snapshot', path], { cwd: directory, windowsHide: true, timeout: 15_000 });
	await once(child, 'spawn');
	const closed = once(child, 'close');
	const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
	let stderr = false;
	child.stderr.on('data', () => { stderr = true; });
	let sequence = 0;
	async function rpc(method: string, params: object) {
		const id = ++sequence;
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
		const line = await lines.next();
		assert.ok(!line.done, `Unexpected EOF during ${method}`);
		const response = JSON.parse(line.value);
		assert.deepStrictEqual([response.jsonrpc, response.id], ['2.0', id]);
		return response;
	}

	try {
		const init = await rpc('initialize', { protocolVersion, clientInfo: { name: 'nyala-smoke', version: '1' }, capabilities: {} });
		assert.strictEqual(init.result.protocolVersion, protocolVersion);
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
		const list = await rpc('tools/list', {});
		assert.deepStrictEqual(list.result.tools.map((tool: { name: string }) => tool.name), [read, propose]);
		if (revoke) {
			const denied = await rpc('tools/call', { name: read, arguments: { path: join(root, 'other.json') } });
			assert.strictEqual(denied.error.code, -32602);
		}
		const approved = await rpc('tools/call', { name: read, arguments: {} });
		assert.deepStrictEqual(JSON.parse(approved.result.content[0].text), request);
		if (revoke) {
			rmSync(path);
		}
		const submit = await rpc('tools/call', { name: propose, arguments: draft });
		assert.strictEqual(submit.result.isError, revoke);
		const retry = await rpc('tools/call', { name: propose, arguments: { ...draft, summary: 'Replacement' } });
		assert.strictEqual(retry.result.isError, true);
		child.stdin.end();
		assert.deepStrictEqual(await closed, [0, null]);
		assert.ok((await lines.next()).done && !stderr, 'Unexpected sidecar output');
		assert.deepStrictEqual(readdirSync(directory).sort(), revoke ? [] : ['request.json', 'response.json']);
		if (!revoke) {
			assert.deepStrictEqual(JSON.parse(readFileSync(join(directory, 'response.json'), 'utf8')), { version: 1, ...draft });
		}
	} finally {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill();
		}
		await closed;
	}
}

const root = realpathSync(mkdtempSync(join(tmpdir(), 'nyala mcp-')));
try {
	for (const scenario of cases) {
		await exercise(root, scenario);
		console.log(`PASS  MCP ${scenario.task} produced one review draft`);
	}
	await exercise(root, cases[0], true);
	console.log('PASS  MCP refused an alternate path and a revoked grant');
} finally {
	rmSync(root, { recursive: true, force: true });
}
