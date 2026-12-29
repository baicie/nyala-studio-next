/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { CancellationError, isCancellationError } from '../../../../../base/common/errors.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../../base/common/network.js';
import { basename, dirname, extname, joinPath } from '../../../../../base/common/resources.js';
import { URI } from '../../../../../base/common/uri.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { localize } from '../../../../../nls.js';
import { IFileDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { hasOpenReadWriteCloseCapability, IFileService } from '../../../../../platform/files/common/files.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { INyalaResultExportParams, INyalaResultExportResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { IProgressService, ProgressLocation } from '../../../../../platform/progress/common/progress.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { INyalaQueryExecutionService } from './nyalaQueryExecutionService.js';
import { INyalaQueryResultsService } from './nyalaQueryResultsService.js';

export type NyalaExportFormat = INyalaResultExportParams['format'];
export const INyalaResultExportService = createDecorator<INyalaResultExportService>('nyalaResultExportService');

export interface INyalaResultExportService {
	readonly _serviceBrand: undefined;
	save(format: NyalaExportFormat): Promise<void>;
}

// Streaming cursors only know the total on the final page. Retained results report it on every chunk.
type FileChunk = Omit<INyalaResultExportResult, 'rowCount'> & { readonly rowCount: number | undefined };

/** A sibling file keeps partial writes out of the chosen destination. Only one fragment is in flight. */
export async function writeResultFile(files: IFileService, target: URI, read: (cursor: string | null) => Promise<FileChunk>, token: CancellationToken): Promise<number> {
	const provider = files.getProvider(target.scheme);
	if (target.scheme !== Schemas.file || target.authority || target.query || target.fragment || !provider || !hasOpenReadWriteCloseCapability(provider)) {
		throw new Error('local file required');
	}
	const check = () => {
		if (token.isCancellationRequested) {
			throw new CancellationError();
		}
	};
	check();
	const temp = joinPath(dirname(target), '.nyala-' + generateUuid() + '.tmp');
	const fd = await provider.open(temp, { create: true, unlock: false });
	let moved = false;
	try {
		let total: number | undefined;
		let position = 0;
		let cursor: string | null = null;
		const seen = new Set<string>();
		try {
			do {
				check();
				const chunk = await read(cursor);
				check();
				const bytes = VSBuffer.fromString(chunk.text);
				total ??= chunk.rowCount;
				if (chunk.rowCount !== total || !bytes.byteLength || position + bytes.byteLength > 64 * 1024 * 1024
					|| (chunk.hasMore ? !chunk.nextCursor : chunk.nextCursor !== null) || (chunk.nextCursor && (seen.has(chunk.nextCursor) || seen.size + 1 >= 4096))) {
					throw new Error('invalid result stream');
				}
				let offset = 0;
				while (offset < bytes.byteLength) {
					check();
					const count = await provider.write(fd, position, bytes.buffer, offset, bytes.byteLength - offset);
					if (count <= 0 || count > bytes.byteLength - offset) {
						throw new Error('incomplete file write');
					}
					offset += count;
					position += count;
				}
				cursor = chunk.nextCursor;
				if (cursor) {
					seen.add(cursor);
				}
			} while (cursor !== null);
		} finally {
			await provider.close(fd);
		}
		check();
		if (total === undefined || !Number.isSafeInteger(total) || total < 0) {
			throw new Error('missing or invalid final row count');
		}
		await files.move(temp, target, false, undefined, token);
		moved = true;
		return total;
	} finally {
		if (!moved) {
			await files.del(temp);
		}
	}
}

export class NyalaResultExportService extends Disposable implements INyalaResultExportService {
	declare readonly _serviceBrand: undefined;
	private running: Promise<void> | undefined;
	private readonly shutdown = new CancellationTokenSource();

	constructor(
		@INyalaQueryResultsService private readonly results: INyalaQueryResultsService,
		@INyalaQueryExecutionService private readonly execution: INyalaQueryExecutionService,
		@IFileDialogService private readonly dialogs: IFileDialogService,
		@IFileService private readonly files: IFileService,
		@IProgressService private readonly progress: IProgressService,
		@INotificationService private readonly notifications: INotificationService,
		@ILifecycleService lifecycle: ILifecycleService,
	) {
		super();
		this._register(lifecycle.onWillShutdown(event => {
			this.shutdown.cancel();
			if (this.running) {
				event.join(this.running, { id: 'nyala.export', label: localize('nyala.export.shutdown', 'Closing the result file') });
			}
		}));
	}

	override dispose(): void {
		this.shutdown.dispose(true);
		super.dispose();
	}

	async save(format: NyalaExportFormat): Promise<void> {
		if (this.running) {
			this.notifications.info(localize('nyala.export.busy', 'An export is already in progress.'));
			return;
		}
		this.running = this.saveActive(format).catch(error => {
			if (!isCancellationError(error)) {
				this.notifications.error(localize('nyala.export.failure', 'Could not export the complete result. Check the connection, result lifetime and destination folder.'));
			}
		});
		try {
			await this.running;
		} finally {
			this.running = undefined;
		}
	}

	private async saveActive(format: NyalaExportFormat): Promise<void> {
		const { exportExecutionId, resultId, queryId } = this.results.active;
		if (!exportExecutionId || !resultId || !queryId) {
			this.notifications.info(localize('nyala.export.noResult', 'Select a MySQL or PostgreSQL query with an available result to export.'));
			return;
		}
		const name = format.toUpperCase();
		const target = await this.dialogs.showSaveDialog({
			title: localize('nyala.export.title', 'Export Complete Result as {0}', name),
			defaultUri: joinPath(await this.dialogs.defaultFilePath(Schemas.file), 'nyala-result.' + format),
			filters: [{ name, extensions: [format] }],
			availableFileSystems: [Schemas.file],
		});
		if (!target || this.shutdown.token.isCancellationRequested) {
			return;
		}
		if (target.scheme !== Schemas.file || target.authority || extname(target).toLowerCase() !== '.' + format || await this.files.exists(target)) {
			this.notifications.warn(localize('nyala.export.existing', 'Choose a new local file ending in .{0}. Existing files are kept unchanged.', format));
			return;
		}
		const active = this.results.active;
		if (active.queryId !== queryId || active.exportExecutionId !== exportExecutionId || active.resultId !== resultId) {
			throw new Error('result changed');
		}
		const lease = this.execution.acquireResult(exportExecutionId, resultId);
		if (!lease) {
			throw new Error('result expired');
		}
		const source = new CancellationTokenSource(this.shutdown.token);
		const watch = this.results.onDidChange(() => {
			if (!this.execution.canExport(lease)) {
				source.cancel();
			}
		});
		try {
			const count = await this.progress.withProgress({
				location: ProgressLocation.Notification,
				title: localize('nyala.export.progress', 'Exporting complete query result as {0}…', name),
				cancellable: true,
			}, () => writeResultFile(this.files, target, cursor => this.execution.exportChunk(lease, format, cursor), source.token), () => source.cancel());
			this.notifications.info(localize('nyala.export.done', 'Exported {0} rows to {1}.', count, basename(target)));
		} finally {
			watch.dispose();
			source.dispose();
			lease.dispose();
		}
	}
}
