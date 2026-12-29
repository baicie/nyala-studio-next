/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { $, addDisposableListener, append, clearNode, EventType } from '../../../../../base/browser/dom.js';
import { Button } from '../../../../../base/browser/ui/button/button.js';
import { streamToBuffer } from '../../../../../base/common/buffer.js';
import { CancellationToken, CancellationTokenSource } from '../../../../../base/common/cancellation.js';
import { isCancellationError } from '../../../../../base/common/errors.js';
import { Disposable, DisposableStore } from '../../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../../base/common/network.js';
import { basename, extname } from '../../../../../base/common/resources.js';
import { URI } from '../../../../../base/common/uri.js';
import { localize } from '../../../../../nls.js';
import { IFileDialogService } from '../../../../../platform/dialogs/common/dialogs.js';
import { IFileService } from '../../../../../platform/files/common/files.js';
import { INyalaMetadataDescribeResult } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { defaultButtonStyles } from '../../../../../platform/theme/browser/defaultStyles.js';
import { NyalaSqlDialect } from '../../query/common/nyalaSqlStatements.js';
import { INyalaObjectLocation, qualifiedName } from '../common/nyalaCatalog.js';
import { NyalaGridDraft } from '../common/nyalaGridDraft.js';
import { INyalaTableImport, matchImportColumns, maxImportBytes, parseTableImport, prepareTableImport } from '../common/nyalaTableImport.js';
import './media/nyalaTableImport.css';

function sampleText(value: string | null): string {
	if (value === null) {
		return 'NULL';
	}
	// Quote text to distinguish an empty string and the word NULL from a missing value.
	return value.length <= 96 ? JSON.stringify(value) : JSON.stringify(value.slice(0, 96)) + '…';
}

/** A transient file snapshot and column mapping. Only an editable insert draft leaves this panel. */
export class NyalaTableImport extends Disposable {
	private readonly controls = this._register(new DisposableStore());
	private request: CancellationTokenSource | undefined;

	constructor(
		private readonly root: HTMLElement,
		private readonly location: INyalaObjectLocation,
		private readonly metadata: INyalaMetadataDescribeResult,
		private readonly dialect: NyalaSqlDialect,
		private readonly onDraft: (draft: NyalaGridDraft) => void,
		private readonly onClose: () => void,
		@IFileDialogService private readonly dialogs: IFileDialogService,
		@IFileService private readonly files: IFileService,
	) {
		super();
		root.classList.add('nyala-import');
		root.hidden = true;
		this._register(addDisposableListener(root, EventType.KEY_DOWN, event => {
			if (!root.hidden && event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
				event.stopPropagation();
				event.preventDefault();
				this.finish();
			}
		}));
	}

	async open(): Promise<void> {
		if (this.request || this._store.isDisposed) {
			return;
		}
		const request = this.request = new CancellationTokenSource();
		const { token } = request;
		this.root.hidden = false;
		this.message(localize('nyala.import.panel.reading', "Waiting for a local CSV or JSON file…"), false);
		try {
			const selection = await this.dialogs.showOpenDialog({
				title: localize('nyala.import.panel.title', "Import Table Data"),
				canSelectFiles: true, canSelectFolders: false, canSelectMany: false,
				filters: [{ name: localize('nyala.import.panel.formats', "CSV and JSON"), extensions: ['csv', 'json'] }],
				availableFileSystems: [Schemas.file],
			});
			if (token.isCancellationRequested) {
				return;
			}
			if (!selection?.length) {
				this.finish();
				return;
			}
			const file = selection[0];
			const extension = extname(file).toLowerCase();
			if (selection.length !== 1 || file.scheme !== Schemas.file || file.authority || file.query || file.fragment ||
				/^[/\\]{2}/.test(file.path) || (extension !== '.csv' && extension !== '.json')) {
				this.message(localize('nyala.import.panel.local', "Choose one local .csv or .json file."));
				return;
			}
			const bytes = await this.read(file, token);
			if (token.isCancellationRequested || !bytes) {
				return;
			}
			const csv = extension === '.csv';
			let source: INyalaTableImport;
			try {
				source = parseTableImport(bytes, csv ? 'csv' : 'json');
			} catch (error) {
				this.message(error instanceof Error ? error.message : localize('nyala.import.panel.format', "Check the file format and UTF-8 encoding."));
				return;
			}
			this.mapping(source, basename(file).replace(/[\p{Cc}\p{Cf}]/gu, '?'), csv);
		} catch (error) {
			// File provider failures can include full paths and file contents.
			if (!token.isCancellationRequested) {
				if (isCancellationError(error)) {
					this.finish();
				} else {
					this.message(localize('nyala.import.panel.readError', "Could not read this file. Check its permissions and try again."));
				}
			}
		} finally {
			if (this.request === request) {
				this.request = undefined;
			}
			request.dispose();
		}
	}

	private async read(file: URI, token: CancellationToken): Promise<Uint8Array | undefined> {
		const stat = await this.files.stat(file);
		if (token.isCancellationRequested) {
			return undefined;
		}
		if (!stat.isFile || stat.isSymbolicLink || stat.size < 1 || stat.size > maxImportBytes) {
			this.message(localize('nyala.import.panel.limit', "Choose a nonempty file up to 1 MiB. Symbolic links are not supported."));
			return undefined;
		}
		// Read one byte beyond the cap to detect growth without importing a truncated prefix.
		const stream = await this.files.readFileStream(file, { limits: { size: maxImportBytes }, length: maxImportBytes + 1 }, token);
		const bytes = await streamToBuffer(stream.value);
		if (token.isCancellationRequested) {
			return undefined;
		}
		if (bytes.byteLength !== stat.size || stream.etag !== stat.etag) {
			this.message(localize('nyala.import.panel.modified', "The file changed during the read. Choose it again."));
			return undefined;
		}
		return bytes.buffer;
	}

	private button(bar: HTMLElement, id: string, label: string, run: () => void, primary = false): Button {
		const button = this.controls.add(new Button(bar, { ...defaultButtonStyles, small: true, secondary: !primary }));
		button.element.classList.add('nyala-import-' + id);
		button.label = label;
		this.controls.add(button.onDidClick(run));
		return button;
	}

	private reset(): void {
		this.controls.clear();
		clearNode(this.root);
	}

	private actions(retry = true): HTMLElement {
		const bar = append(this.root, $('.nyala-object-toolbar'));
		if (retry) {
			this.button(bar, 'open', localize('nyala.import.panel.choose', "Choose Another File…"), () => this.open());
		}
		this.button(bar, 'cancel', localize('nyala.import.panel.cancel', "Cancel"), () => this.finish());
		return bar;
	}

	private message(message: string, error = true): void {
		this.reset();
		const status = append(this.root, $('p.nyala-import-status', { role: 'status', tabindex: -1 }, message));
		status.classList.toggle('error', error);
		this.actions(error);
		status.focus();
	}

	private mapping(source: INyalaTableImport, file: string, csv: boolean): void {
		this.reset();
		if (this.metadata.columns.length > 32) {
			this.message(localize('nyala.import.panel.width', "Choose a table with at most 32 columns."));
			return;
		}
		const target = qualifiedName(this.location.name, this.location.schema, this.dialect);
		const summary = append(this.root, $('h3', { tabindex: -1 },
			localize('nyala.import.panel.summary', "Import {0} into {1} · {2}", file, target,
				source.rows.length === 1 ? localize('nyala.import.panel.one', "1 row") : localize('nyala.import.panel.rows', "{0} rows", source.rows.length))));
		append(this.root, $('p.nyala-object-hint', {}, csv
			? localize('nyala.import.panel.csv', "An unquoted empty field means NULL. A quoted empty field means empty text. Omit a column to use its database default.")
			: localize('nyala.import.panel.json', "JSON null means SQL NULL. An empty string stays empty. Omit a column to use its database default.")));
		const title = localize('nyala.import.panel.mapping', "Column Mapping");
		const scroll = append(this.root, $('.nyala-object-structure', { role: 'region', 'aria-label': title, tabindex: 0 }));
		const table = append(scroll, $('table.nyala-import-mapping', { 'aria-label': title }));
		const head = append(append(table, $('thead')), $('tr'));
		for (const heading of [
			localize('nyala.import.panel.destination', "Table Column"), localize('nyala.import.panel.type', "Type"),
			localize('nyala.import.panel.default', "Default"), localize('nyala.import.panel.source', "File Column"),
			localize('nyala.import.panel.sample', "Sample (First {0})", Math.min(3, source.rows.length)),
		]) {
			append(head, $('th', { scope: 'col' }, heading));
		}
		const body = append(table, $('tbody'));
		const mapping = matchImportColumns(source, this.metadata);
		const samples: HTMLElement[] = [];
		for (const [index, column] of this.metadata.columns.entries()) {
			const row = append(body, $('tr'));
			append(row, $('td', {}, column.name));
			append(row, $('td', {}, column.nativeType + (column.primaryKey ? ' · PK' : column.nullable ? '' : ' · NOT NULL')));
			append(row, $('td', {}, column.defaultValue ?? '—'));
			const select = append(append(row, $('td')), $<HTMLSelectElement>('select', {
				name: 'source', 'aria-label': localize('nyala.import.panel.map', "File column for {0}", column.name)
			}));
			append(select, $('option', { value: '-1' }, localize('nyala.import.panel.omit', "Omit Column")));
			for (const [i, name] of source.columns.entries()) {
				append(select, $('option', { value: String(i) }, name));
			}
			select.value = String(mapping[index]);
			samples.push(append(row, $('td.nyala-import-sample')));
			this.controls.add(addDisposableListener(select, EventType.CHANGE, () => {
				mapping[index] = select.selectedIndex - 1;
				validate();
			}));
		}
		const ignored = append(this.root, $('p.nyala-object-hint.nyala-import-ignored'));
		const status = append(this.root, $('p.nyala-import-status', { role: 'status' }));
		let draft: NyalaGridDraft | undefined;
		const stage = this.button(this.actions(), 'stage', localize('nyala.import.panel.stage', "Create Insert Draft"), () => {
			if (draft) {
				this.finish(draft);
			}
		}, true);
		const validate = () => {
			draft = undefined;
			for (const [index, cell] of samples.entries()) {
				const field = mapping[index];
				cell.textContent = field < 0 ? '—' : source.rows.slice(0, 3).map(row => sampleText(row[field])).join(' · ');
			}
			const unused = source.columns.filter((_, i) => !mapping.includes(i));
			ignored.hidden = !unused.length;
			ignored.textContent = localize('nyala.import.panel.unused', "File columns omitted from the draft ({0}) · {1}", unused.length, unused.join(', '));
			try {
				draft = prepareTableImport(this.location, this.metadata, this.dialect, source, mapping);
				status.textContent = localize('nyala.import.panel.valid', "All rows passed validation. Review the draft before authorizing any inserts.");
			} catch (error) {
				status.textContent = error instanceof Error ? error.message : localize('nyala.import.panel.invalid', "Check the column mapping and values.");
			}
			stage.enabled = !!draft;
			status.classList.toggle('error', !draft);
		};
		validate();
		summary.focus();
	}

	private finish(draft?: NyalaGridDraft): void {
		this.request?.cancel();
		this.request = undefined;
		this.root.hidden = true;
		this.reset();
		if (draft) {
			this.onDraft(draft);
		} else {
			this.onClose();
		}
	}

	override dispose(): void {
		this.request?.cancel();
		this.root.hidden = true;
		this.reset();
		super.dispose();
	}
}
