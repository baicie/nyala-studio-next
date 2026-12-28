/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { localize } from '../../../../../nls.js';
import { INotificationService } from '../../../../../platform/notification/common/notification.js';
import { connectionParams, INyalaNetworkTarget, NyalaRequestError } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeRequest.js';
import { IQuickInputService } from '../../../../../platform/quickinput/common/quickInput.js';
import { ServicesAccessor } from '../../../../../platform/instantiation/common/instantiation.js';
import { connectionTargetLabel, INyalaConnectionProfile, INyalaConnectionService } from '../common/nyalaConnectionService.js';
import { profileLabelError } from '../common/nyalaCatalog.js';
import { promptSecret } from '../../bootstrap/browser/nyalaSecretInput.js';

export async function promptConnectionPassword(input: IQuickInputService, target: INyalaNetworkTarget, name: string): Promise<string | undefined> {
	return promptSecret(input, {
		title: localize('nyala.connection.password', "{0}: Password", name),
		prompt: localize('nyala.connection.passwordPrompt', "Stored in secret storage. Leave blank for a connection without a password."),
		validateInput: async value => {
			try {
				connectionParams({ ...target, password: value });
				return undefined;
			} catch {
				return localize('nyala.connection.invalidPassword', "Use up to 4096 UTF-8 bytes without a null character.");
			}
		},
	});
}

export async function editProfile(accessor: ServicesAccessor, profile: INyalaConnectionProfile, kind: 'rename' | 'duplicate' | 'group' | 'password'): Promise<void> {
	const input = accessor.get(IQuickInputService);
	const service = accessor.get(INyalaConnectionService);
	const notifications = accessor.get(INotificationService);
	const { displayName, target, profileId } = profile;
	try {
		if (kind === 'password') {
			if (target.driver !== 'sqlite' && service.setPassword) {
				const password = await promptConnectionPassword(input, target, connectionTargetLabel(target));
				if (password !== undefined) {
					await service.setPassword(profileId, password);
				}
			}
			return;
		}
		const group = kind === 'group';
		const title = group ? localize('nyala.profile.groupTitle', "Move {0} to Group", displayName)
			: kind === 'rename' ? localize('nyala.profile.renameTitle', "Rename Connection")
				: localize('nyala.profile.duplicateTitle', "Duplicate Connection");
		const value = group ? profile.group ?? '' : kind === 'rename' ? displayName : localize('nyala.profile.copy', "{0} (Copy)", displayName);
		const name = await input.input({
			title, value,
			prompt: group ? localize('nyala.profile.groupPrompt', "Enter a new or existing group name. Leave blank to remove the connection from its group.")
				: kind === 'duplicate' ? localize('nyala.profile.duplicatePrompt', "Enter a name for the new connection. Passwords and sessions are excluded.") : undefined,
			validateInput: async value => profileLabelError(value, group),
		});
		if (name !== undefined) {
			service.manageProfile?.(profileId, { kind, name });
			if (kind === 'duplicate' && target.driver !== 'sqlite') {
				notifications.info(localize('nyala.profile.copyPassword', "Use Set Password on {0} before connecting.", name.trim()));
			}
		}
	} catch (error) {
		notifications.error(error instanceof NyalaRequestError ? error.safeDetail : localize('nyala.profile.error', "The connection settings could not be saved."));
	}
}
