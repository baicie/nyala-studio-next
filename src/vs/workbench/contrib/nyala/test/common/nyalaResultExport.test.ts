/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { URI } from '../../../../../base/common/uri.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { FileSystemProviderCapabilities, IFileService } from '../../../../../platform/files/common/files.js';
import { writeResultFile } from '../../query/common/nyalaResultExport.js';

suite('Nyala result files', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();
	const target = URI.file('/exports/result.json');

	function sink(fail = false) {
		const bytes: number[] = [];
		const events: string[] = [];
		const files = {
			getProvider: () => ({
				capabilities: FileSystemProviderCapabilities.FileOpenReadWriteClose,
				open: async (uri: URI) => {
					assert.match(uri.path, /^\/exports\/\.nyala-.*\.tmp$/);
					events.push('open');
					return 1;
				},
				write: async (_fd: number, pos: number, data: Uint8Array, offset: number, length: number) => {
					assert.strictEqual(pos, bytes.length);
					if (fail) {
						return 0;
					}
					const size = Math.min(2, length);
					bytes.push(...data.subarray(offset, offset + size));
					return size;
				},
				close: async () => events.push('close'),
			}),
			del: async () => events.push('discard'),
			move: async (_temp: URI, file: URI, overwrite: boolean) => {
				assert.strictEqual(file, target);
				assert.strictEqual(overwrite, false);
				events.push('publish');
			}
		} as unknown as IFileService;
		return { files, bytes, events };
	}

	test('serializes partial file writes in UTF-8 byte order before publishing', async () => {
		const { files, bytes, events } = sink();
		const rows = await writeResultFile(files, target, async cursor => cursor === null
			? { text: '雪', rowCount: 2, hasMore: true, nextCursor: 'next' }
			: { text: '末尾', rowCount: 2, hasMore: false, nextCursor: null }, CancellationToken.None);
		assert.strictEqual(rows, 2);
		assert.deepStrictEqual([new TextDecoder().decode(Uint8Array.from(bytes)), events], ['雪末尾', ['open', 'close', 'publish']]);
	});

	test('cancellation during a read discards the file, including the last chunk', async () => {
		const { files, events, bytes } = sink();
		const source = store.add(new CancellationTokenSource());
		await assert.rejects(writeResultFile(files, target, async () => {
			source.cancel();
			return { text: '{}', rowCount: 0, hasMore: false, nextCursor: null };
		}, source.token));
		assert.deepStrictEqual([bytes, events], [[], ['open', 'close', 'discard']]);
	});

	test('short writes, changing totals and cursor loops never publish partial data', async () => {
		for (const scenario of ['disk', 'total', 'loop']) {
			const { files, events } = sink(scenario === 'disk');
			await assert.rejects(writeResultFile(files, target, async cursor => ({
				text: 'x', rowCount: scenario === 'total' && cursor ? 2 : 1, hasMore: true, nextCursor: scenario === 'total' && cursor ? 'end' : 'again',
			}), CancellationToken.None));
			assert.deepStrictEqual(events, ['open', 'close', 'discard']);
		}
	});

	test('counts the final page towards the 4096 page limit', async () => {
		for (const pages of [4096, 4097]) {
			const { files, events } = sink();
			let page = 0;
			const result = writeResultFile(files, target, async () => {
				const hasMore = ++page < pages;
				return { text: 'x', rowCount: pages, hasMore, nextCursor: hasMore ? String(page) : null };
			}, CancellationToken.None);
			if (pages === 4096) {
				assert.strictEqual(await result, pages);
			} else {
				await assert.rejects(result);
			}
			assert.strictEqual(page, 4096);
			assert.deepStrictEqual(events, ['open', 'close', pages === 4096 ? 'publish' : 'discard']);
		}
	});

	test('rejects remote destinations before reading any rows', async () => {
		const { files, events } = sink();
		await assert.rejects(writeResultFile(files, target.with({ scheme: 'https' }), async () => assert.fail(), CancellationToken.None));
		assert.deepStrictEqual(events, []);
	});
});
