/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { VSBuffer } from '../../../../../base/common/buffer.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { join } from '../../../../../base/common/path.js';
import { isWindows } from '../../../../../base/common/platform.js';
import { URI } from '../../../../../base/common/uri.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { localize } from '../../../../../nls.js';
import { IEnvironmentService, INativeEnvironmentService } from '../../../../../platform/environment/common/environment.js';
import { FileOperationResult, IFileService, toFileOperationResult } from '../../../../../platform/files/common/files.js';
import { assistantCodexCommand, INyalaAssistantRequest, INyalaProposal, parseAssistantProposal } from '../common/nyalaAssistant.js';

/** A private, short-lived exchange outside the project. Only this instance knows its directory. */
export class NyalaAssistantGrant {
	private readonly id = generateUuid();
	readonly expiresAt = Date.now() + 15 * 60 * 1000;
	private readonly directory: URI;
	private readonly snapshot: URI;
	private readonly contents: string;
	private pending: Promise<void> | undefined;
	private revoked = false;
	private cleanup: Promise<void> | undefined;

	constructor(
		private readonly request: INyalaAssistantRequest,
		@IEnvironmentService private readonly environment: IEnvironmentService,
		@IFileService private readonly files: IFileService,
	) {
		this.directory = URI.joinPath(environment.cacheHome, 'nyala-assistant', this.id);
		this.snapshot = URI.joinPath(this.directory, 'request.json');
		this.contents = JSON.stringify({ version: 1, id: this.id, expiresAt: this.expiresAt, ...request });
	}

	async issue(): Promise<string> {
		const root = (this.environment as Partial<INativeEnvironmentService>).appBundleRoot;
		if (typeof root !== 'string' || this.directory.scheme !== 'file' || Date.now() >= this.expiresAt) {
			throw new Error();
		}
		const runtime = isWindows ? join(root, 'nyala-runtime.exe') : join(root, 'MacOS', 'nyala-runtime');
		if (!await this.files.exists(URI.file(runtime)) || this.revoked || this.pending) {
			throw new Error();
		}
		this.pending = this.write();
		await this.pending;
		if (this.revoked || Date.now() >= this.expiresAt) {
			throw new Error();
		}
		return assistantCodexCommand(runtime, this.directory.fsPath, this.snapshot.fsPath, isWindows);
	}

	private async write(): Promise<void> {
		await this.files.createFolder(this.directory);
		if (!this.revoked) {
			await this.files.createFile(this.snapshot, VSBuffer.fromString(this.contents));
		}
	}

	async read(token: CancellationToken): Promise<INyalaProposal | undefined> {
		CancellationToken.throwIfCanceled(token);
		const response = URI.joinPath(this.directory, 'response.json');
		if (this.revoked || Date.now() >= this.expiresAt || !await this.files.exists(response)) {
			return undefined;
		}
		const read = async (resource: URI, size: number) => {
			const stat = await this.files.stat(resource);
			if (!stat.isFile || stat.isSymbolicLink || stat.size > size) {
				throw new Error();
			}
			return (await this.files.readFile(resource, { limits: { size } }, token)).value.toString();
		};
		const proposal = parseAssistantProposal(await read(response, 32768), this.id, this.request);
		if (!proposal || await read(this.snapshot, 65536) !== this.contents || this.revoked || Date.now() >= this.expiresAt) {
			throw new Error(localize('nyala.assistant.invalid', "The response did not match the approved evidence."));
		}
		CancellationToken.throwIfCanceled(token);
		return proposal;
	}

	revoke(): Promise<void> {
		this.revoked = true;
		return this.cleanup ??= this.remove();
	}

	private async remove(): Promise<void> {
		if (!this.pending) {
			return;
		}
		// A close during createFile must still remove the grant after the write settles.
		await this.pending.catch(() => undefined);
		try {
			await this.files.del(this.directory, { recursive: true });
		} catch (error) {
			// Delete validation can report any failed stat as FILE_NOT_FOUND. Confirm absence directly.
			try {
				await this.files.stat(this.directory);
			} catch (statError) {
				if (toFileOperationResult(statError) === FileOperationResult.FILE_NOT_FOUND) {
					return;
				}
				throw statError;
			}
			throw error;
		}
	}
}
