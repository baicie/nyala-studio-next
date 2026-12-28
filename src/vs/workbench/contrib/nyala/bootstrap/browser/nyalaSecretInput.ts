/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IInputBox, IInputOptions, IQuickInputService, QuickInputType } from '../../../../../platform/quickinput/common/quickInput.js';

export function promptSecret(input: IQuickInputService, options: IInputOptions): Promise<string | undefined> {
	const prompt = input.input({ ...options, password: true });
	// Quick Input reuses its DOM input after hiding. Clear it while the controller
	// still owns the field, both after acceptance and on Escape or focus loss.
	const box = input.currentQuickInput?.type === QuickInputType.InputBox ? input.currentQuickInput as IInputBox : undefined;
	const cleanup = box?.onWillHide(() => { box.value = ''; });
	return prompt.finally(() => cleanup?.dispose());
}
