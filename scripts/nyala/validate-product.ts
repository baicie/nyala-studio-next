/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const packageJson = readJson('package.json');
const productJson = readJson('product.json');
const upstreamBase = readJson('nyala/upstream-base.json');
const nodeVersion = readFileSync('.nvmrc', 'utf8').trim();
const defaultChatAgent = productJson.defaultChatAgent;

assert.equal(packageJson.version, '1.0.0-rc.5', 'package.json version must remain 1.0.0-rc.5');
assert.equal(readJson('extensions/copilot/package.json').engines.vscode, '^' + packageJson.version);
assert.ok(readFileSync('rust/crates/nyala-runtime/Cargo.toml', 'utf8').split(/\r?\n/).includes(`version = "${packageJson.version}"`), 'runtime version must match the desktop package');
assert.ok(readFileSync('src/vs/platform/product/common/product.ts', 'utf8').includes(`version: '${packageJson.version}'`), 'web fallback must match the desktop package');
assert.equal(productJson.nameShort, 'Nyala Studio');
assert.equal(productJson.applicationName, 'nyala-studio');
assert.equal(productJson.dataFolderName, '.nyala-studio');
assert.equal(productJson.urlProtocol, 'nyala');
assert.ok(defaultChatAgent, 'defaultChatAgent must define the disabled product boundary');
assert.equal(defaultChatAgent.extensionId, '', 'disabled Chat must not name an installable extension');
assert.equal(defaultChatAgent.chatExtensionId, '', 'disabled Chat must not name an installable chat extension');
assert.equal(defaultChatAgent.providerExtensionId, '', 'disabled Chat must not name a provider extension');
for (const [provider, config] of Object.entries(defaultChatAgent.provider)) {
	assert.equal(config.id, '', `disabled Chat provider ${provider} must not enable authentication`);
	assert.equal(config.name, '', `disabled Chat provider ${provider} must not expose a sign-in label`);
}
for (const field of [
	'documentationUrl',
	'termsStatementUrl',
	'privacyStatementUrl',
	'entitlementUrl',
	'entitlementSignupLimitedUrl',
	'tokenEntitlementUrl',
	'mcpRegistryDataUrl',
	'mcpConnectorsUrl',
	'managedSettingsUrl'
]) {
	assert.equal(defaultChatAgent[field], '', `disabled Chat field ${field} must be empty`);
}
assert.equal(productJson.extensionApiVersion, upstreamBase.tag, 'extensionApiVersion must equal the Code OSS baseline tag in nyala/upstream-base.json');
assert.match(readFileSync('src/vs/platform/product/common/product.ts', 'utf8'), new RegExp(`extensionApiVersion: '${upstreamBase.tag.replace(/\./g, '\\.')}'`), 'the out-of-sources product fallback must report the same extensionApiVersion');

// Runtime egress gates that live in upstream files. An upstream sync that drops any one brings
// the outbound connection back, and only the native smoke would notice.
assert.match(readFileSync('src/vs/platform/agentHost/browser/agentHostEnablementService.ts', 'utf8'), /super\(!isWeb && hasDefaultChatAgent\(productService\),/, 'the desktop Agent Host enablement must stay off when the product disables the default chat agent');
assert.match(readFileSync('src/vs/platform/agentHost/electron-main/electronAgentHostStarter.ts', 'utf8'), /async start\(\): Promise<IAgentHostConnection> \{\r?\n(?:\t\t\/\/.*\r?\n)*\t\tif \(!hasDefaultChatAgent\(this\._productService\)\) \{\r?\n\t\t\tthrow new AgentHostStartError\(/, 'the main-process Agent Host starter must refuse to spawn when the product disables the default chat agent');
assert.match(readFileSync('src/mainImpl.ts', 'utf8'), /app\.on\('session-created', session => session\.setSpellCheckerLanguages\(\[\]\)\);/, 'src/mainImpl.ts must clear the spellchecker languages of every session so Chromium does not download Hunspell dictionaries');

// Blank defaultChatAgent IDs do not stop a bundled chat extension from loading: every folder under
// extensions/ is scanned as a built-in, so each one that contributes a chat participant, chat
// provider or chat session must be listed in skipBuiltinExtensions.
const skipBuiltinExtensions = new Set((productJson.skipBuiltinExtensions ?? []).map(id => id.toLowerCase()));
const testOnlyExtensions = new Set(['vscode-api-tests']);
const chatContributionPoints = ['chatParticipants', 'languageModelChatProviders', 'chatSessions', 'chatAgents'];
for (const entry of readdirSync('extensions', { withFileTypes: true })) {
	const manifestPath = join('extensions', entry.name, 'package.json');
	if (!entry.isDirectory() || testOnlyExtensions.has(entry.name) || !existsSync(manifestPath)) {
		continue;
	}
	const manifest = readJson(manifestPath);
	const points = chatContributionPoints.filter(point => manifest.contributes?.[point]);
	if (points.length) {
		const id = `${manifest.publisher}.${manifest.name}`;
		assert.ok(skipBuiltinExtensions.has(id.toLowerCase()), `built-in ${id} contributes ${points.join(', ')} and must be listed in product.json skipBuiltinExtensions`);
	}
}
// Nyala database connectors are local availability declarations. Executable extension entry
// points would bypass the Rust runtime ownership and credential boundary.
for (const driver of ['mysql', 'postgresql']) {
	const folder = join('extensions', 'nyala-' + driver);
	const manifest = readJson(join(folder, 'package.json'));
	const labels = readJson(join(folder, 'package.nls.json'));
	const id = 'nyala.' + driver;
	assert.equal(`${manifest.publisher}.${manifest.name}`, id, 'unexpected Nyala connector identity');
	assert.ok(!skipBuiltinExtensions.has(id), `${id} must be bundled locally`);
	assert.ok(!manifest.main && !manifest.browser && !manifest.activationEvents && !manifest.extensionDependencies, `${id} must remain declarative`);
	assert.ok(labels.displayName && labels.description, `${id} needs localized labels`);
}

// The extensions/ scan above cannot see extensions that a packaged build resolves from
// product.json builtInExtensions. Apply the same chat restriction to any entry that maps to a
// folder in this repository, and refuse chat-related entries outright.
for (const entry of productJson.builtInExtensions ?? []) {
	const name = String(entry?.name ?? '');
	if (!name) {
		continue;
	}
	const folder = name.includes('.') ? name.slice(name.indexOf('.') + 1) : name;
	const manifestPath = join('extensions', folder, 'package.json');
	const manifest = existsSync(manifestPath) ? readJson(manifestPath) : undefined;
	if (manifest) {
		const id = `${manifest.publisher}.${manifest.name}`;
		const points = chatContributionPoints.filter(point => manifest.contributes?.[point]);
		if (points.length) {
			assert.ok(skipBuiltinExtensions.has(id.toLowerCase()), `builtInExtensions entry ${name} resolves to extensions/${folder}, which contributes ${points.join(', ')} and must be listed in product.json skipBuiltinExtensions`);
		}
	}
	assert.ok(!/copilot|chat/i.test(name) || skipBuiltinExtensions.has(name.toLowerCase()), `builtInExtensions entry ${name} looks like a chat extension and must be listed in product.json skipBuiltinExtensions`);
}
assert.ok(skipBuiltinExtensions.has('github.copilot-chat'), 'product.json skipBuiltinExtensions must list GitHub.copilot-chat');

assert.match(upstreamBase.sha, /^[a-f0-9]{40}$/, 'upstream baseline SHA must be complete');
assert.equal(upstreamBase.packageManager, 'pnpm');
assert.match(upstreamBase.packageManagerVersion, /^\d+\.\d+\.\d+$/);
assert.equal(packageJson.packageManager, `${upstreamBase.packageManager}@${upstreamBase.packageManagerVersion}`, 'package manager must match the upstream baseline');
assert.ok(existsSync('pnpm-lock.yaml') && !existsSync('package-lock.json'), 'the root must use the upstream pnpm lockfile');
assert.equal(upstreamBase.node, nodeVersion, 'upstream baseline Node version must match .nvmrc');

console.log('Nyala product baseline is valid.');
