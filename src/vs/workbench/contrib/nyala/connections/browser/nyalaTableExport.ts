/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { raceCancellationError } from '../../../../../base/common/async.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../../base/common/errors.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../../base/common/network.js';
import { equals } from '../../../../../base/common/objects.js';
import { basename, extname, joinPath } from '../../../../../base/common/resources.js';
import { URI } from '../../../../../base/common/uri.js';
import { localize } from '../../../../../nls.js';
import { IFileDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import type { NyalaCell } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { IProgressService, ProgressLocation } from '../../../../../platform/progress/common/progress.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { ILifecycleService } from '../../../../services/lifecycle/common/lifecycle.js';
import { INyalaQueryContextService } from '../../query/common/nyalaQueryContext.js';
import { INyalaQueryExecutionService, INyalaResultPage, INyalaResultLease } from '../../query/common/nyalaQueryExecutionService.js';
import { NyalaExportFormat, writeResultFile } from '../../query/common/nyalaResultExport.js';
import { INyalaObjectLocation, qualifiedName } from '../common/nyalaCatalog.js';
import { withObjectResult } from '../common/nyalaObjectPreview.js';
import { filteredStatement, INyalaFilterScope } from '../common/nyalaTableFilter.js';

/** Match the formula protection in the Rust CSV encoder, including headers. */
function quoted(text: string): string {
	const protect = /^[\t\r\n]/.test(text) || /^[\s\p{Cc}]*[=+@\uff1d\uff0b\uff0d\uff20-]/u.test(text);
	return '"' + (protect ? '\'' : '') + text.replaceAll('"', '""') + '"';
}

function csv(cell: NyalaCell): string {
	switch (cell.type) {
		case 'null': return '';
		case 'int64':
		case 'decimal': return cell.text;
		case 'string': return quoted(cell.value);
		case 'bool':
		case 'float64': return String(cell.value);
		case 'date':
		case 'timestampTz': return quoted(cell.iso);
		case 'bytes': return quoted(cell.data);
	}
}

/** SQLite uses a forward-only Rust cursor. Encode exactly one bounded page per file write. */
function sqliteReader(execution: INyalaQueryExecutionService, lease: INyalaResultLease, format: NyalaExportFormat, token: CancellationToken) {
	let columns: INyalaResultPage['columns'] | undefined;
	let count = 0;
	return async (cursor: string | null) => {
		const page = await raceCancellationError(execution.fetchPage(lease, cursor, 1000), token);
		columns ??= page.columns;
		if (!columns.length || !equals(columns, page.columns) || page.rows.some(row => row.length !== page.columns.length) ||
			(!page.rows.length && (page.hasMore || cursor !== null))) {
			throw new Error('inconsistent table page');
		}
		let text: string;
		if (format === 'csv') {
			const header = cursor === null ? columns.map(c => quoted(c.name)).join(',') + '\r\n' : '';
			text = header + page.rows.map(row => row.map(csv).join(',') + '\r\n').join('');
		} else {
			const header = cursor === null ? '{"columns":' + JSON.stringify(columns) + ',"rows":[' : ',';
			text = header + page.rows.map(row => JSON.stringify(row)).join(',') + (page.hasMore ? '' : ']}');
		}
		count += page.rows.length;
		// The final SQLite page reports the exact number consumed by the cursor.
		if (!page.hasMore && page.rowCountEstimate !== count) {
			throw new Error('incomplete table');
		}
		return { text, rowCount: page.hasMore ? undefined : count, hasMore: page.hasMore, nextCursor: page.nextCursor };
	};
}

/** Owned by the table page. Export always opens a fresh read on its original session. */
export class NyalaTableExport extends Disposable {
	private request: CancellationTokenSource | undefined;

	constructor(
		@INyalaQueryContextService private readonly contexts: INyalaQueryContextService,
		@INyalaQueryExecutionService private readonly executions: INyalaQueryExecutionService,
		@IQuickInputService private readonly quick: IQuickInputService,
		@IFileDialogService private readonly dialogs: IFileDialogService,
		@IFileService private readonly files: IFileService,
		@IProgressService private readonly progress: IProgressService,
		@INotificationService private readonly notifications: INotificationService,
		@ILifecycleService private readonly lifecycle: ILifecycleService,
	) {
		super();
	}

	override dispose(): void {
		this.request?.cancel();
		super.dispose();
	}

	async save(table: INyalaObjectLocation, token: CancellationToken, scope?: INyalaFilterScope): Promise<void> {
		if (this._store.isDisposed || this.request || token.isCancellationRequested || table.kind !== 'table') {
			return;
		}
		const source = this.request = new CancellationTokenSource(token);
		let writing: Promise<number> | undefined;
		const shutdown = this.lifecycle.onWillShutdown(event => {
			source.cancel();
			if (writing) {
				event.join(writing.then(() => { }, () => { }), { id: 'nyala.tableExport', label: localize('nyala.export.shutdown', "Closing the result file") });
			}
		});
		try {
			const label = table.schema ? table.schema + '.' + table.name : table.name;
			if (scope) {
				const current = scope.filter.conditions.length
					? localize('nyala.tableExport.matches', "All Matching Rows")
					: localize('nyala.tableExport.sorted', "All Rows in Current Order");
				const selection = await this.quick.pick([
					{ label: current, description: localize('nyala.tableExport.pages', "Include every page in the current order"), wholeTable: false },
					{ label: localize('nyala.tableExport.entire', "Entire Table"), description: localize('nyala.tableExport.ignore', "Ignore filters and sort order"), wholeTable: true },
				], { placeHolder: localize('nyala.tableExport.scope', "Choose which rows of {0} to export", label) }, source.token);
				if (!selection || source.token.isCancellationRequested) {
					return;
				}
				if (selection.wholeTable) {
					scope = undefined;
				}
			}
			const matching = !!scope?.filter.conditions.length;
			const placeHolder = matching
				? localize('nyala.tableExport.pickMatches', "Export all matching rows of {0} to a new local file", label)
				: localize('nyala.tableExport.pick', "Export all rows of {0} to a new local file", label);
			const choice = await this.quick.pick([
				{ label: 'CSV', format: 'csv' as const, description: localize('nyala.tableExport.csv', "Headers and text with formula protection") },
				{ label: 'JSON', format: 'json' as const, description: localize('nyala.tableExport.json', "Column metadata and typed values") },
			], { placeHolder }, source.token);
			if (!choice || source.token.isCancellationRequested) {
				return;
			}
			const format = choice.format;
			const name = format.toUpperCase();
			const folder = await this.dialogs.defaultFilePath(Schemas.file);
			if (source.token.isCancellationRequested) {
				return;
			}
			const target = await this.dialogs.showSaveDialog({
				title: matching
					? localize('nyala.tableExport.titleMatches', "Export All Matching Rows of {0} as {1}", label, name)
					: localize('nyala.tableExport.title', "Export All Rows of {0} as {1}", label, name),
				defaultUri: joinPath(folder, 'nyala-table.' + format),
				filters: [{ name, extensions: [format] }],
				availableFileSystems: [Schemas.file],
			});
			if (!target || source.token.isCancellationRequested) {
				return;
			}
			if (target.scheme !== Schemas.file || target.authority || target.query || target.fragment || extname(target).toLowerCase() !== '.' + format || await this.files.exists(target)) {
				this.notifications.warn(localize('nyala.export.existing', "Choose a new local file ending in .{0}. Existing files are kept unchanged.", format));
				return;
			}
			if (source.token.isCancellationRequested) {
				return;
			}
			writing = this.progress.withProgress({
				location: ProgressLocation.Notification,
				title: matching
					? localize('nyala.tableExport.progressMatches', "Exporting all matching rows as {0}…", name)
					: localize('nyala.tableExport.progress', "Exporting all rows as {0}…", name),
				cancellable: true,
			}, () => this.write(table, format, target, source.token, scope), () => source.cancel());
			const count = await writing;
			this.notifications.info(localize('nyala.export.done', "Exported {0} rows to {1}.", count, basename(target)));
		} catch (error) {
			if (!isCancellationError(error) && !source.token.isCancellationRequested) {
				this.notifications.error(localize('nyala.tableExport.failed', "Could not export all rows. Check the session, destination and row size. Files are limited to 64 MiB. MySQL and PostgreSQL results are limited to 10,000 rows and 16 MiB."));
			}
		} finally {
			shutdown.dispose();
			source.dispose();
			this.request = undefined;
		}
	}

	private write(table: INyalaObjectLocation, format: NyalaExportFormat, target: URI, token: CancellationToken, scope?: INyalaFilterScope): Promise<number> {
		return withObjectResult(this.contexts, this.executions, table, token, driver => {
			if (driver !== 'sqlite' && (!table.schema || !this.contexts.runtimeState.supportsResultExport)) {
				throw new Error('missing schema or export capability');
			}
			return scope ? filteredStatement(table, driver, scope) : { sql: 'SELECT * FROM ' + qualifiedName(table.name, table.schema, driver) };
		}, async ({ lease, binding, token: readToken }) => {
			const read = binding.driver === 'sqlite' || !binding.driver
				? sqliteReader(this.executions, lease, format, readToken)
				: (cursor: string | null) => raceCancellationError(this.executions.exportChunk(lease, format, cursor), readToken);
			return writeResultFile(this.files, target, read, readToken);
		}, 300_000);
	}
}
