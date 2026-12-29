/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

// The Workbench-facing connection service (N-201). It is the only place the renderer learns about
// sessions, and it owns their identity: a `NyalaConnection` is a user connection (a persisted
// profile plus the session the runtime opened for it), never a mutable global "current
// connection". A tab that later runs queries holds its own `INyalaConnectionHandle`, and every
// call carries the session id, its generation and the runtime generation they belong to.
//
// Nothing here touches a database directly: each call goes through the typed main-process bridge
// (`nyalaRuntimeIpc.ts`), which validates it against the v1 contract and forwards it to the
// window's own runtime process (ADR 0004 section 3, ADR 0006).

import { SequencerByKey } from '../../../../../base/common/async.js';
import { CancellationToken } from '../../../../../base/common/cancellation.js';
import { Emitter, Event } from '../../../../../base/common/event.js';
import { createDecorator } from '../../../../../platform/instantiation/common/instantiation.js';
import { Disposable } from '../../../../../base/common/lifecycle.js';
import { localize } from '../../../../../nls.js';
import { hasKey } from '../../../../../base/common/types.js';
import { generateUuid } from '../../../../../base/common/uuid.js';
import { ExtensionIdentifier } from '../../../../../platform/extensions/common/extensions.js';
import { ILogService } from '../../../../../platform/log/common/log.js';
import { ISecretStorageService } from '../../../../../platform/secrets/common/secrets.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../../platform/storage/common/storage.js';
import { INyalaMetadataDescribeResult, INyalaMetadataListObjectsResult, NYALA_ERROR_KINDS } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeContract.generated.js';
import { INyalaQueryStateChangedEvent, INyalaRuntimeCallResult, INyalaRuntimeState, NyalaRuntimeCommand } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeIpc.js';
import { INyalaRuntimeErrorObject } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeProtocol.js';
import { asRuntimeError, connectionParams, connectionTarget, INyalaConnectionTarget, INyalaNetworkTarget, NyalaRequestError } from '../../../../../platform/nyalaRuntime/common/nyalaRuntimeRequest.js';
import { IExtensionService } from '../../../../services/extensions/common/extensions.js';
import { favoriteOf, INyalaProfilePreferences, NYALA_FAVORITE_LIMIT, NyalaProfileEdit, profileLabelError, profilePreferences, sameFavorite } from './nyalaCatalog.js';

/** A connection the user added: a persisted target and the session opened for it. */
export interface INyalaConnectionProfile extends INyalaProfilePreferences {
	/** Stable within the workbench; the runtime knows no profile ids. */
	readonly profileId: string;
	readonly displayName: string;
	readonly target: INyalaConnectionTarget;
}

/** Never use a connection string or credential as a label. */
export function connectionTargetLabel(target: INyalaConnectionTarget): string {
	if (target.driver === 'sqlite') {
		return target.path.split(/[\\/]/).pop() || target.path;
	}
	const host = target.host.includes(':') ? `[${target.host}]` : target.host;
	return `${target.database} @ ${host}:${target.port} (${target.user})`;
}

export function connectionTargetDescription(target: INyalaConnectionTarget): string {
	return target.driver === 'sqlite' ? target.path : localize('nyala.connection.networkMode', "{0} · {1}", networkDriverName(target.driver), target.sslMode);
}

export function networkDriverName(driver: INyalaNetworkTarget['driver']): string {
	return driver === 'mysql' ? 'MySQL' : 'PostgreSQL';
}

export function supportsDriver(service: INyalaConnectionService, driver: INyalaConnectionTarget['driver']): boolean {
	return driver === 'sqlite' || (driver === 'mysql' ? service.canUseMySQL : service.canUsePostgreSQL) === true;
}

function targetKey(target: INyalaConnectionTarget): string {
	return target.driver === 'sqlite' ? target.path
		: JSON.stringify([target.driver, target.host, target.port, target.database, target.user, target.sslMode]);
}

function credentialKey(profileId: string): string {
	return `nyala.connection.${profileId}`;
}

/**
 * The identity a query tab will hold (ADR 0006). Every value is captured when the session opens:
 * once the runtime restarts, `runtimeGeneration` no longer matches and the session is void.
 */
export interface INyalaConnectionHandle {
	readonly profileId: string;
	readonly sessionId: string;
	readonly sessionGeneration: number;
	readonly runtimeGeneration: number;
}

export type NyalaConnectionStatus = 'disconnected' | 'testing' | 'connecting' | 'connected' | 'error' | 'lost';

export interface INyalaConnectionState {
	readonly profile: INyalaConnectionProfile;
	readonly status: NyalaConnectionStatus;
	/** Present when `status` is `error` or `lost`. */
	readonly error?: INyalaRuntimeErrorObject | { readonly message: string };
	readonly handle?: INyalaConnectionHandle;
}

export const INyalaRuntimeBridge = createDecorator<INyalaRuntimeBridge>('nyalaRuntimeBridge');
// A service identifier needs the brand; the injected value is the decorator above.
export interface INyalaRuntimeBridge {
	readonly _serviceBrand: undefined;
	getState(): Promise<INyalaRuntimeState>;
	call<T>(command: NyalaRuntimeCommand, params: object, token?: CancellationToken): Promise<INyalaRuntimeCallResult<T>>;
	readonly onDidChangeState: Event<INyalaRuntimeState>;
	/** `query.stateChanged` relayed from the window's runtime, tagged with its generation. */
	readonly onDidChangeQueryState: Event<INyalaQueryStateChangedEvent>;
}

export const INyalaConnectionService = createDecorator<INyalaConnectionService>('nyalaConnectionService');
interface INyalaSessionAccess {
	readonly profileId: string;
	readonly action: 'disconnect' | 'metadata' | 'refresh';
	veto(): void;
}

export interface INyalaConnectionService {
	readonly _serviceBrand: undefined;
	readonly onDidChangeConnections: Event<void>;
	readonly onWillAccessSession?: Event<INyalaSessionAccess>;
	readonly onDidChangeRuntime: Event<INyalaRuntimeState>;
	readonly connections: readonly INyalaConnectionState[];
	readonly runtimeState: INyalaRuntimeState;
	readonly canUsePostgreSQL?: boolean;
	readonly canUseMySQL?: boolean;
	/**
	 * Adds a profile or updates the stored credential for the same target. Returns the identity
	 * of the new or existing profile.
	 */
	addProfile(profile: Omit<INyalaConnectionProfile, 'profileId'>, password?: string): Promise<string>;
	/** Profile editing is only available on the window service which owns persistent profiles. */
	manageProfile?(profileId: string, edit: NyalaProfileEdit): string;
	setPassword?(profileId: string, password: string): Promise<void>;
	/** Loads the profiles saved by earlier windows; sessions are not restored. */
	restoreProfiles(): Promise<void>;
	/** Asks the main process where this window's runtime is; resolves the live state. */
	refreshRuntime(): Promise<INyalaRuntimeState>;
	connect(profileId: string): Promise<void>;
	disconnect(profileId: string): Promise<void>;
	/** Notify the service that the server behind this exact session was lost. */
	reportConnectionLoss?(handle: INyalaConnectionHandle, reason?: 'transaction'): void;
	refresh(profileId: string): Promise<void>;
	/** The root catalog a connected profile last loaded. */
	catalog(profileId: string): INyalaCatalog | undefined;
	/** Resume a page only with the cursor returned for the same kinds. */
	listObjects(handle: INyalaConnectionHandle, kinds: readonly ('schema' | 'table' | 'view' | 'index')[], cursor?: string, schema?: string, filter?: string): Promise<INyalaMetadataListObjectsResult>;
	describe(handle: INyalaConnectionHandle, object: { readonly schema?: string; readonly name: string }, details?: boolean): Promise<INyalaMetadataDescribeResult>;
}

/** The stable part of the tree a profile expands into. */
export interface INyalaCatalog {
	/** Network connections list schemas (MySQL databases) before objects. */
	readonly schemas?: readonly string[];
	readonly schemaCursor?: string;
	readonly tables: string[];
	readonly views: string[];
	readonly indexes: string[];
	/** The first mixed page was incomplete. Each group must start its own filtered listing. */
	readonly partial?: boolean;
}

/**
 * The service behind the Connections view. One instance per workbench window; the main process
 * gives this window's calls its own runtime process, so two windows never see one another's
 * sessions.
 */
export class NyalaConnectionService extends Disposable implements INyalaConnectionService {

	declare readonly _serviceBrand: undefined;

	private readonly _onDidChangeConnections = this._register(new Emitter<void>());
	readonly onDidChangeConnections = this._onDidChangeConnections.event;
	private readonly _onWillAccessSession = this._register(new Emitter<INyalaSessionAccess>());
	readonly onWillAccessSession = this._onWillAccessSession.event;

	private readonly _onDidChangeRuntime = this._register(new Emitter<INyalaRuntimeState>());
	readonly onDidChangeRuntime = this._onDidChangeRuntime.event;

	private readonly states = new Map<string, INyalaConnectionState>();
	private readonly additions = new SequencerByKey<string>();
	private readonly catalogs = new Map<string, INyalaCatalog>();
	private lastRuntimeGeneration = 0;
	/**
	 * One counter per profile, bumped whenever a new connect, disconnect, refresh or runtime state
	 * supersedes whatever that profile was doing. A response may only commit while its attempt is
	 * still the current one; an older connect closes the session it opened instead of installing it.
	 */
	private readonly attempts = new Map<string, number>();
	/**
	 * Sessions the runtime opened for a profile that the row no longer shows: a superseded connect
	 * whose reply arrived late, a reconnect that replaced a handle, a refresh that decided the
	 * session was unusable. Closing is best effort, so a session the runtime refused to close stays
	 * here — it is still open, and only a later close attempt may forget it. Pruning happens on
	 * every runtime generation change, because a new runtime knows none of them.
	 */
	private readonly stranded = new Map<string, INyalaConnectionHandle>();
	private readonly closingLostSessions = new Map<string, Promise<boolean>>();

	constructor(
		private readonly bridge: INyalaRuntimeBridge,
		private readonly logService: ILogService,
		private readonly storageService?: IStorageService,
		private readonly secrets?: ISecretStorageService,
		private readonly extensions?: Pick<IExtensionService, 'extensions' | 'whenInstalledExtensionsRegistered'>,
	) {
		super();
		this._register(this.bridge.onDidChangeState(state => this.onRuntimeState(state)));
	}

	get connections(): readonly INyalaConnectionState[] {
		return [...this.states.values()];
	}

	get runtimeState(): INyalaRuntimeState {
		return this.currentRuntimeState;
	}

	get canUsePostgreSQL(): boolean {
		return this.runtimeState.supportsPostgreSQL === true && this.connectorEnabled('postgresql');
	}

	get canUseMySQL(): boolean {
		return this.runtimeState.supportsMySQL === true && this.connectorEnabled('mysql');
	}

	private connectorEnabled(driver: INyalaNetworkTarget['driver']): boolean {
		return this.runtimeState.status === 'ready' &&
			this.extensions?.extensions.some(extension => extension.isBuiltin && ExtensionIdentifier.equals(extension.identifier, 'nyala.' + driver)) === true;
	}

	private currentRuntimeState: INyalaRuntimeState = { generation: 0, status: 'idle' };
	private pendingRuntimeRead: Promise<INyalaRuntimeState> | undefined;

	/**
	 * Reads the runtime state the main process holds for this window. The first read only records
	 * the generation: whatever sessions existed before this renderer did not survive a reload.
	 */
	async refreshRuntime(): Promise<INyalaRuntimeState> {
		// The palette, view and workspace restoration may all need the same initial read.
		const request = this.pendingRuntimeRead ??= this.bridge.getState();
		try {
			const state = await request;
			if (this.pendingRuntimeRead === request && !this._store.isDisposed) {
				this.onRuntimeState(state);
			}
			return this.currentRuntimeState;
		} finally {
			if (this.pendingRuntimeRead === request) {
				this.pendingRuntimeRead = undefined;
			}
		}
	}

	/** Catalog entries of a connected profile, for the tree. */
	catalog(profileId: string): INyalaCatalog | undefined {
		return this.catalogs.get(profileId);
	}

	async addProfile(profile: Omit<INyalaConnectionProfile, 'profileId'>, password?: string): Promise<string> {
		const target = connectionTarget(profile.target);
		const key = targetKey(target);
		return this.additions.queue(key, async () => {
			const existing = this.connections.find(row => !row.profile.duplicate && targetKey(row.profile.target) === key);
			const profileId = existing?.profile.profileId ?? `p_${generateUuid()}`;
			if (target.driver !== 'sqlite') {
				await this.storePassword(profileId, target, password ?? '');
			}
			if (!existing) {
				this.states.set(profileId, { profile: { profileId, displayName: profile.displayName, target }, status: 'disconnected' });
				this.saveProfiles();
				this._onDidChangeConnections.fire();
			}
			return profileId;
		});
	}

	/** A label, folder or bookmark change must not invalidate an in-flight session. */
	manageProfile(profileId: string, edit: NyalaProfileEdit): string {
		const state = this.states.get(profileId);
		if (!state) {
			throw new NyalaRequestError(localize('nyala.profile.missing', "The connection is no longer available."));
		}
		const { profile } = state;
		let id = profileId;
		if (edit.kind === 'favorite') {
			const item = favoriteOf(edit.object);
			if (!item) {
				throw new NyalaRequestError(localize('nyala.profile.invalidFavorite', "This object cannot be added to favorites."));
			}
			const favorites = [...profile.favorites ?? []];
			const index = favorites.findIndex(candidate => sameFavorite(candidate, item));
			if (index >= 0) {
				favorites.splice(index, 1);
			} else if (favorites.length < NYALA_FAVORITE_LIMIT) {
				favorites.push(item);
			} else {
				throw new NyalaRequestError(localize('nyala.profile.favoriteLimit', "Remove a favorite first. This connection already has {0} favorites.", NYALA_FAVORITE_LIMIT));
			}
			this.states.set(id, { ...state, profile: { ...profile, favorites } });
		} else {
			const error = profileLabelError(edit.name, edit.kind === 'group');
			if (error) {
				throw new NyalaRequestError(error);
			}
			const name = edit.name.trim();
			if (edit.kind === 'duplicate') {
				id = `p_${generateUuid()}`;
				this.states.set(id, {
					profile: { profileId: id, displayName: name, group: profile.group, target: connectionTarget(profile.target), duplicate: true },
					status: 'disconnected',
				});
			} else {
				const patch = edit.kind === 'rename' ? { displayName: name } : { group: name || undefined };
				this.states.set(id, { ...state, profile: { ...profile, ...patch } });
			}
		}
		this.saveProfiles();
		this._onDidChangeConnections.fire();
		return id;
	}

	async setPassword(profileId: string, password: string): Promise<void> {
		const target = this.states.get(profileId)?.profile.target;
		if (!target || target.driver === 'sqlite') {
			throw new NyalaRequestError(localize('nyala.profile.networkOnly', "Select a network connection to set a password."));
		}
		await this.additions.queue(targetKey(target), () => this.storePassword(profileId, target, password));
	}

	/** Bind credentials to both a profile and its validated endpoint, including TLS policy. */
	private async storePassword(profileId: string, target: INyalaNetworkTarget, password: string): Promise<void> {
		if (!supportsDriver(this, target.driver) || !this.secrets) {
			throw new NyalaRequestError(connectorUnavailable(target.driver));
		}
		try {
			connectionParams({ ...target, password });
			await this.secrets.set(credentialKey(profileId), JSON.stringify([targetKey(target), password]));
		} catch {
			throw new NyalaRequestError(localize('nyala.connection.secretWrite', "The {0} password could not be saved.", networkDriverName(target.driver)));
		}
	}

	async restoreProfiles(): Promise<void> {
		const raw = this.storageService?.get(NYALA_PROFILES_STORAGE_KEY, StorageScope.PROFILE, '');
		const stored = parseStoredProfiles(raw);
		const usedIds = new Set<string>();
		const usedTargets = new Set<string>();
		// Drop unrecognized fields (including stray credentials) from plain profile storage.
		let migrated = stored.length > 0 && JSON.stringify(stored) !== raw;
		for (const profile of stored) {
			const target = storedTarget(profile);
			const key = targetKey(target);
			if (!profile.duplicate && usedTargets.has(key)) {
				migrated = true;
				continue;
			}
			// Profiles saved by the path-derived scheme may share an id with another path after a
			// lossy replacement (`a-b` and `a/b`), and they are re-keyed to a fresh stable id. New
			// ids (`p_<uuid>`) are kept, so the same profile keeps its identity across windows.
			const legacy = !PROFILE_ID_PATTERN.test(profile.profileId);
			let profileId = profile.profileId;
			if (legacy || usedIds.has(profileId)) {
				profileId = `p_${generateUuid()}`;
				migrated = true;
			}
			usedIds.add(profileId);
			if (!profile.duplicate) {
				usedTargets.add(key);
			}
			if (this.states.has(profileId)) {
				// A second restore must not replace a live row (and forget the session it holds).
				continue;
			}
			this.states.set(profileId, {
				profile: {
					profileId,
					displayName: profile.displayName,
					...profilePreferences(profile),
					target,
				},
				status: 'disconnected',
			});
		}
		if (migrated) {
			this.saveProfiles();
		}
		this._onDidChangeConnections.fire();
	}

	/** Writes the profiles, never a session; called after an addition and after a removal. */
	private saveProfiles(): void {
		if (!this.storageService) {
			return;
		}
		const stored = this.connections.map(({ profile }) => storedProfile(profile.profileId, profile.displayName, profile.target, profile));
		this.storageService.store(NYALA_PROFILES_STORAGE_KEY, JSON.stringify(stored), StorageScope.PROFILE, StorageTarget.MACHINE);
	}

	/** Resolve a credential only for the outgoing request, never for the profile or the session. */
	private async requestConnection<T>(command: NyalaRuntimeCommand.TestConnection | NyalaRuntimeCommand.OpenConnection, profile: INyalaConnectionProfile, attempt: number): Promise<INyalaRuntimeCallResult<T> | undefined> {
		const { profileId, target } = profile;
		if (target.driver === 'sqlite') {
			return this.bridge.call<T>(command, target);
		}
		if (!supportsDriver(this, target.driver)) {
			throw new NyalaRequestError(connectorUnavailable(target.driver));
		}
		let credential: unknown;
		try {
			const value = await this.secrets?.get(credentialKey(profileId));
			credential = value && JSON.parse(value);
		} catch {
			// Do not expose a provider exception or malformed secret in the renderer log.
		}
		if (!this.isCurrent(profileId, attempt)) {
			return undefined;
		}
		if (!Array.isArray(credential) || credential[0] !== targetKey(target) || typeof credential[1] !== 'string') {
			throw new NyalaRequestError(localize('nyala.connection.secretMissing', "Use Set Password on this {0} connection, then reconnect.", networkDriverName(target.driver)));
		}
		if (!supportsDriver(this, target.driver)) {
			throw new NyalaRequestError(connectorUnavailable(target.driver));
		}
		try {
			return await this.bridge.call<T>(command, { ...target, password: credential[1] });
		} catch {
			throw new NyalaRequestError(localize('nyala.connection.networkBridgeError', "Could not send the {0} connection request.", networkDriverName(target.driver)));
		}
	}

	private isPinned(profileId: string, action: INyalaSessionAccess['action'] = 'disconnect'): boolean {
		let vetoed = false;
		this._onWillAccessSession.fire({ profileId, action, veto: () => { vetoed = true; } });
		return vetoed;
	}

	async connect(profileId: string): Promise<void> {
		const state = this.states.get(profileId);
		if (!state || this.isPinned(profileId)) {
			return;
		}
		const attempt = this.beginAttempt(profileId);
		let opened: INyalaConnectionHandle | undefined;
		await this.withState(profileId, attempt, 'connecting', async profile => {
			try {
				// Reconnecting a profile is an explicit new session, and a profile never has two.
				// Every session this workbench still knows about — the row's own and any earlier
				// one that failed to close — must be confirmed gone first. If one survives, the
				// profile keeps that closeable handle and no new session is opened.
				const remaining = await this.retireSessions(profileId);
				if (!this.isCurrent(profileId, attempt)) {
					return;
				}
				if (remaining.length > 0) {
					this.catalogs.delete(profileId);
					this.update(profileId, {
						status: 'error',
						handle: remaining[0],
						error: { message: localize('nyala.connection.closeFailed', 'The previous session could not be closed. Disconnect again before reconnecting.') },
					});
					return;
				}
				if (this.states.get(profileId)?.handle) {
					this.catalogs.delete(profileId);
					this.update(profileId, { status: 'connecting', handle: undefined, error: undefined });
				}
				if (profile.target.driver !== 'sqlite') {
					await this.extensions?.whenInstalledExtensionsRegistered();
					if (!this.isCurrent(profileId, attempt)) {
						return;
					}
				}
				const tested = await this.requestConnection(NyalaRuntimeCommand.TestConnection, profile, attempt);
				if (!tested || !this.isCurrent(profileId, attempt)) {
					return;
				}
				if (!tested.ok) {
					this.fail(profileId, attempt, tested.error);
					return;
				}
				// The generation that answered is the one this session will belong to.
				this.noteRuntimeGeneration(tested.runtimeGeneration);
				if (!this.acceptGeneration(tested.runtimeGeneration)) {
					this.fail(profileId, attempt, runtimeLostWhileConnecting());
					return;
				}
				const reply = await this.requestConnection<{ sessionId: string; sessionGeneration: number }>(NyalaRuntimeCommand.OpenConnection, profile, attempt);
				if (!reply) {
					return;
				}
				if (!this.isCurrent(profileId, attempt)) {
					if (reply.ok) {
						// Superseded while the runtime was opening. The session is real, so it is
						// either closed here or remembered as stranded — never dropped on the floor.
						await this.closeSession({ profileId, sessionId: reply.result.sessionId, sessionGeneration: reply.result.sessionGeneration, runtimeGeneration: reply.runtimeGeneration });
					}
					return;
				}
				if (!reply.ok) {
					this.fail(profileId, attempt, reply.error);
					return;
				}
				this.noteRuntimeGeneration(reply.runtimeGeneration);
				const handle: INyalaConnectionHandle = {
					profileId,
					sessionId: reply.result.sessionId,
					sessionGeneration: reply.result.sessionGeneration,
					runtimeGeneration: reply.runtimeGeneration,
				};
				opened = handle;
				if (!this.acceptGeneration(handle.runtimeGeneration)) {
					opened = undefined;
					await this.closeSession(handle);
					this.fail(profileId, attempt, runtimeLostWhileConnecting());
					return;
				}
				const catalog = await this.readCatalog(handle);
				if (!this.isCurrent(profileId, attempt)) {
					opened = undefined;
					await this.closeSession(handle);
					return;
				}
				if (!catalog.ok) {
					// The open succeeded but the catalog did not. The Connections view cannot show
					// this profile, so the session is given back to the runtime — or, if the runtime
					// will not take it, kept as a closeable handle instead of being forgotten.
					const closed = await this.closeSession(handle);
					opened = undefined;
					if (!this.isCurrent(profileId, attempt)) {
						return;
					}
					if (closed) {
						this.fail(profileId, attempt, catalog.error);
					} else {
						// The runtime would not close it. Keep the handle so Disconnect can retry, but
						// never present the profile as connected or as having a usable catalog.
						this.catalogs.delete(profileId);
						this.update(profileId, { status: 'error', handle, error: catalog.error });
					}
					return;
				}
				this.catalogs.set(profileId, catalog.catalog);
				this.update(profileId, { status: 'connected', handle, error: undefined });
				opened = undefined;
			} catch (error) {
				// A rejection the bridge raised (IPC failure, a bug) is not an RPC answer. The session
				// this attempt opened must not outlive it, and a session that could not be closed is
				// remembered rather than abandoned: the profile's row is left describing it.
				if (opened) {
					const closed = await this.closeSession(opened);
					if (!closed) {
						this.update(profileId, {
							status: 'error',
							handle: opened,
							error: { message: localize('nyala.connection.closeFailed', 'The previous session could not be closed. Disconnect again before reconnecting.') },
						});
					}
					opened = undefined;
				}
				throw error;
			}
		});
	}

	async disconnect(profileId: string, force = false): Promise<void> {
		if (!force && this.isPinned(profileId)) {
			return;
		}
		const attempt = this.beginAttempt(profileId);
		const state = this.states.get(profileId);
		if (!state) {
			return;
		}
		// Disconnect is the user's retry path: it closes the row's session *and* anything left
		// stranded for this profile, so a failed close earlier does not require a new window.
		const remaining = await this.retireSessions(profileId);
		if (!this.isCurrent(profileId, attempt)) {
			return;
		}
		if (remaining.length > 0) {
			this.update(profileId, {
				status: 'error',
				handle: remaining[0],
				error: { message: localize('nyala.connection.closeFailed', 'The previous session could not be closed. Disconnect again before reconnecting.') },
			});
			return;
		}
		this.catalogs.delete(profileId);
		this.update(profileId, { status: 'disconnected', handle: undefined, error: undefined });
	}

	reportConnectionLoss(handle: INyalaConnectionHandle, reason?: 'transaction'): void {
		const { profileId } = handle;
		const state = this.states.get(profileId);
		if (!state || (!reason && state.profile.target.driver === 'sqlite') || state.status !== 'connected' || !this.sameHandle(profileId, handle)) {
			return;
		}
		this.beginAttempt(profileId);
		this.catalogs.delete(profileId);
		// Detach the failed session immediately. A manual reconnect waits for its
		// close, including the usual retry path if the runtime refused to close it.
		const closing = this.closeSession(handle);
		this.closingLostSessions.set(profileId, closing);
		void closing.then(() => this.closingLostSessions.delete(profileId));
		this.update(profileId, {
			status: 'lost', handle: undefined,
			error: {
				message: reason || state.profile.target.driver === 'sqlite'
					? localize('nyala.connection.transactionLost', "The transaction session is unavailable. Reconnect to continue.")
					: localize('nyala.connection.networkLost', "The {0} connection was lost. Reconnect to continue.", networkDriverName(state.profile.target.driver))
			},
		});
	}

	async refresh(profileId: string): Promise<void> {
		const state = this.states.get(profileId);
		if (state?.status !== 'connected' || !state.handle || this.isPinned(profileId, 'refresh')) {
			return;
		}
		const attempt = this.beginAttempt(profileId);
		const handle = state.handle;
		const catalog = await this.readCatalog(handle);
		if (!this.isCurrent(profileId, attempt) || !this.sameHandle(profileId, handle) || this.isPinned(profileId, 'metadata')) {
			return;
		}
		if (catalog.ok) {
			this.catalogs.set(profileId, catalog.catalog);
			this._onDidChangeConnections.fire();
			return;
		}

		// A metadata read failing says nothing about the session: a protocol error, a timeout or an
		// IPC hiccup leaves the session open and usable for everything else. Only an error that
		// says the session itself is gone may retire it; discarding the handle otherwise would
		// lose the only reference to a live runtime session.
		if (isSessionGone(catalog.error)) {
			this.catalogs.delete(profileId);
			const closed = await this.closeSession(handle);
			if (!this.isCurrent(profileId, attempt)) {
				return;
			}
			this.update(profileId, closed
				? { status: 'error', handle: undefined, error: catalog.error }
				// The runtime would not close a session it also says is invalid. Keep the handle so
				// Disconnect can retry; the row must not claim to be connected without a catalog.
				: { status: 'error', handle, error: catalog.error });
			return;
		}

		this.catalogs.delete(profileId);
		this.update(profileId, { status: 'error', handle, error: catalog.error });
	}

	private async requestMetadata<T>(handle: INyalaConnectionHandle, command: NyalaRuntimeCommand.ListObjects | NyalaRuntimeCommand.DescribeObject, params: object): Promise<INyalaRuntimeCallResult<T>> {
		const result = await this.bridge.call<T>(command, params);
		if (!result.ok && result.error.data.kind === 'NETWORK_UNREACHABLE') {
			this.reportConnectionLoss(handle);
		}
		return result;
	}

	async listObjects(handle: INyalaConnectionHandle, kinds: readonly ('schema' | 'table' | 'view' | 'index')[], cursor?: string, schema?: string, filter?: string): Promise<INyalaMetadataListObjectsResult> {
		this.assertCurrent(handle);
		const result = await this.requestMetadata<INyalaMetadataListObjectsResult>(handle, NyalaRuntimeCommand.ListObjects, {
			sessionId: handle.sessionId,
			sessionGeneration: handle.sessionGeneration,
			kinds,
			...(schema !== undefined ? { schema } : {}),
			...(cursor !== undefined ? { cursor } : {}),
			...(filter !== undefined ? { filter } : {}),
			limit: 1000,
		});
		if (!result.ok) {
			throw result.error;
		}
		this.assertCurrent(handle, result.runtimeGeneration);
		return result.result;
	}

	async describe(handle: INyalaConnectionHandle, object: { readonly schema?: string; readonly name: string }, details?: boolean): Promise<INyalaMetadataDescribeResult> {
		this.assertCurrent(handle);
		const result = await this.requestMetadata<INyalaMetadataDescribeResult>(handle, NyalaRuntimeCommand.DescribeObject, {
			sessionId: handle.sessionId,
			sessionGeneration: handle.sessionGeneration,
			object,
			...(details ? { details } : {}),
		});
		if (!result.ok) {
			throw result.error;
		}
		this.assertCurrent(handle, result.runtimeGeneration);
		return result.result;
	}

	/**
	 * Records the generation a call answered from. A session is only valid while the generation it
	 * was opened on is still the current one, so this runs before the handle is stored.
	 */
	private noteRuntimeGeneration(generation: number): void {
		// A zero generation means the caller has not read the runtime state yet; the call it is
		// about to make is the first evidence, so it becomes the baseline rather than a restart.
		if (this.currentRuntimeState.generation === 0) {
			this.currentRuntimeState = { generation, status: 'ready' };
			if (this.lastRuntimeGeneration === 0) {
				this.lastRuntimeGeneration = generation;
			}
		}
	}

	/** Refuses a handle from an earlier runtime generation before a request is sent at all. */
	private assertCurrent(handle: INyalaConnectionHandle, generation = handle.runtimeGeneration): void {
		if (this.isPinned(handle.profileId, 'metadata')) {
			throw new NyalaRequestError(localize('nyala.connection.transactionMetadata', "Finish the transaction before loading database objects."));
		}
		if (generation !== handle.runtimeGeneration || this.currentRuntimeState.status !== 'ready' || this.currentRuntimeState.generation !== handle.runtimeGeneration ||
			this.states.get(handle.profileId)?.status !== 'connected' || !this.sameHandle(handle.profileId, handle)) {
			throw new NyalaRequestError(localize('nyala.connection.staleGeneration', 'The runtime restarted; this connection must be opened again.'));
		}
	}

	private onRuntimeState(state: INyalaRuntimeState): void {
		// A pushed change supersedes any pending read of the previous state.
		this.pendingRuntimeRead = undefined;
		const previousGeneration = this.lastRuntimeGeneration;
		this.currentRuntimeState = state;
		const unavailable = state.status === 'failed' || state.status === 'stopped';
		const replaced = previousGeneration !== 0 && state.generation !== previousGeneration;
		if (unavailable || replaced) {
			// The process behind every handle is gone, or cannot currently answer. Nothing in
			// flight may commit after this point; a late connect closes the session it opened.
			// Sessions remembered from the previous generation are unreachable for good, so their
			// names are dropped rather than offered to Disconnect as if they could still be closed.
			if (replaced) {
				this.stranded.clear();
			}
			for (const [profileId, connection] of this.states) {
				this.beginAttempt(profileId);
				if (connection.handle || connection.status === 'connected' || connection.status === 'connecting' || connection.status === 'testing') {
					this.catalogs.delete(profileId);
					this.update(profileId, {
						status: 'lost',
						handle: undefined,
						error: { message: unavailable ? localize('nyala.connection.unavailable', 'The runtime is not available. Reconnect to continue.') : localize('nyala.connection.lost', 'The runtime restarted. Reconnect to continue.') },
					});
				}
			}
		}
		this.lastRuntimeGeneration = state.generation;
		this._onDidChangeRuntime.fire(state);
	}

	private async readCatalog(handle: INyalaConnectionHandle): Promise<{ ok: true; catalog: INyalaCatalog } | { ok: false; error: INyalaRuntimeErrorObject }> {
		const scoped = this.states.get(handle.profileId)?.profile.target.driver !== 'sqlite';
		const listed = await this.requestMetadata<INyalaMetadataListObjectsResult>(handle, NyalaRuntimeCommand.ListObjects, {
			sessionId: handle.sessionId,
			sessionGeneration: handle.sessionGeneration,
			...(scoped ? { kinds: ['schema'] } : {}),
			limit: 1000,
		});
		if (!listed.ok) {
			return { ok: false, error: listed.error };
		}
		const catalog: { tables: string[]; views: string[]; indexes: string[] } = { tables: [], views: [], indexes: [] };
		if (scoped) {
			const { objects, hasMore, nextCursor } = listed.result;
			if (objects.some(object => object.kind !== 'schema') || (hasMore && (!nextCursor || !objects.length))) {
				throw new NyalaRequestError(localize('nyala.connection.invalidSchemas', "The runtime returned an invalid schema list."));
			}
			return { ok: true, catalog: { ...catalog, schemas: objects.map(object => object.name), schemaCursor: hasMore ? nextCursor ?? undefined : undefined } };
		}
		for (const object of listed.result.objects) {
			if (object.kind === 'table') {
				catalog.tables.push(object.name);
			} else if (object.kind === 'view') {
				catalog.views.push(object.name);
			} else if (object.kind === 'index') {
				catalog.indexes.push(object.name);
			}
		}
		return { ok: true, catalog: listed.result.hasMore ? { ...catalog, partial: true } : catalog };
	}

	private fail(profileId: string, attempt: number, error: INyalaRuntimeErrorObject): void {
		if (!this.isCurrent(profileId, attempt)) {
			return;
		}
		this.catalogs.delete(profileId);
		this.update(profileId, { status: 'error', handle: undefined, error });
	}

	private async withState(profileId: string, attempt: number, status: NyalaConnectionStatus, body: (profile: INyalaConnectionProfile) => Promise<void>): Promise<void> {
		const state = this.states.get(profileId);
		if (!state || !this.isCurrent(profileId, attempt)) {
			return;
		}
		this.update(profileId, { status, error: undefined });
		try {
			await body(state.profile);
		} catch (error) {
			if (!this.isCurrent(profileId, attempt)) {
				return;
			}
			const detail = errorMessage(error);
			this.logService.warn(`Nyala: ${profileId} failed: ${detail}`);
			const structured = asRuntimeError(error);
			this.update(profileId, { status: 'error', handle: undefined, error: structured ?? { message: detail } });
		}
	}

	/**
	 * Closes a session and says whether the runtime confirmed it is gone. `INVALID_SESSION` and
	 * `RUNTIME_LOST` also mean gone: the runtime that knew it no longer exists.
	 *
	 * A session that could not be closed is still open. It is remembered in `stranded` so the
	 * workbench never reaches the point of having opened a session it cannot name again; a later
	 * close attempt (a retry, a reconnect, a new runtime generation) may retire it.
	 */
	private async closeSession(handle: INyalaConnectionHandle): Promise<boolean> {
		if (this.isGoneGeneration(handle)) {
			// The runtime that issued this session is not running any more, so nothing is open.
			this.stranded.delete(handle.sessionId);
			return true;
		}
		try {
			const closed = await this.bridge.call(NyalaRuntimeCommand.CloseConnection, { sessionId: handle.sessionId, sessionGeneration: handle.sessionGeneration });
			if (closed.ok) {
				this.stranded.delete(handle.sessionId);
				return true;
			}
			if (closed.error.data.kind === 'INVALID_SESSION' || closed.error.data.kind === 'RUNTIME_LOST') {
				this.stranded.delete(handle.sessionId);
				return true;
			}
			this.stranded.set(handle.sessionId, handle);
			this.logService.warn(`Nyala: closing ${handle.sessionId} failed: ${closed.error.data.kind}`);
			return false;
		} catch (error) {
			this.stranded.set(handle.sessionId, handle);
			this.logService.warn(`Nyala: closing ${handle.sessionId} failed: ${errorMessage(error)}`);
			return false;
		}
	}

	/** A session from an older runtime generation cannot be open in this one. */
	private isGoneGeneration(handle: INyalaConnectionHandle): boolean {
		return this.currentRuntimeState.generation !== handle.runtimeGeneration;
	}

	/**
	 * The sessions still open for a profile: the row's own handle plus anything that failed to
	 * close earlier. A profile must not open a second session while any of these is unaccounted for.
	 */
	private openSessionsOf(profileId: string): INyalaConnectionHandle[] {
		const sessions: INyalaConnectionHandle[] = [];
		const row = this.states.get(profileId)?.handle;
		if (row && !this.isGoneGeneration(row)) {
			sessions.push(row);
		}
		for (const handle of this.stranded.values()) {
			if (handle.profileId === profileId && !this.isGoneGeneration(handle) && !sessions.some(session => session.sessionId === handle.sessionId)) {
				sessions.push(handle);
			}
		}
		return sessions;
	}

	/**
	 * Tries to retire every session the workbench knows about for a profile. Returns the ones the
	 * runtime would not close, which stay in `stranded`.
	 */
	private async retireSessions(profileId: string): Promise<INyalaConnectionHandle[]> {
		const closing = this.closingLostSessions.get(profileId);
		if (closing) {
			await closing;
		}
		const remaining: INyalaConnectionHandle[] = [];
		for (const handle of this.openSessionsOf(profileId)) {
			if (!await this.closeSession(handle)) {
				remaining.push(handle);
			}
		}
		return remaining;
	}

	private beginAttempt(profileId: string): number {
		const attempt = (this.attempts.get(profileId) ?? 0) + 1;
		this.attempts.set(profileId, attempt);
		return attempt;
	}

	private isCurrent(profileId: string, attempt: number): boolean {
		return this.attempts.get(profileId) === attempt;
	}

	private sameHandle(profileId: string, handle: INyalaConnectionHandle): boolean {
		const current = this.states.get(profileId)?.handle;
		return !!current && current.sessionId === handle.sessionId && current.sessionGeneration === handle.sessionGeneration && current.runtimeGeneration === handle.runtimeGeneration;
	}

	/** A generation may only be used while the renderer still knows it as the ready one. */
	private acceptGeneration(generation: number): boolean {
		return this.currentRuntimeState.status === 'ready' && this.currentRuntimeState.generation === generation;
	}

	private update(profileId: string, patch: Partial<INyalaConnectionState>): void {
		const current = this.states.get(profileId);
		if (!current) {
			return;
		}
		this.states.set(profileId, { ...current, ...patch });
		this._onDidChangeConnections.fire();
	}
}

//#region Profiles on disk

/**
 * Profiles are plain user data, kept next to the window's other workbench state (`IStorageService`)
 * and never mixed with a session: a session lives in the runtime process and dies with it
 * (`docs/nyala-kickoff/docs/14-storage.md`). Credentials live exclusively in secret storage.
 */
export const NYALA_PROFILES_STORAGE_KEY = 'nyala.connections.profiles';

/** The ids this scheme writes. Persisted ids outside it are from the old path-derived scheme. */
export const PROFILE_ID_PATTERN = /^p_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Preserve the original flat SQLite record so that old profiles keep their IDs. */
export type INyalaStoredProfile = Pick<INyalaConnectionProfile, 'profileId' | 'displayName'> & INyalaProfilePreferences &
	(INyalaNetworkTarget | { readonly path: string; readonly readOnly: true });

function storedProfile(profileId: string, displayName: string, target: INyalaConnectionTarget, preferences: INyalaProfilePreferences): INyalaStoredProfile {
	const identity = { profileId, displayName, ...profilePreferences(preferences) };
	return target.driver === 'sqlite'
		? { ...identity, path: target.path, readOnly: target.readOnly }
		: { ...identity, ...target };
}

function storedTarget(entry: INyalaStoredProfile): INyalaConnectionTarget {
	return hasKey(entry, { path: true }) ? { driver: 'sqlite', path: entry.path, readOnly: entry.readOnly } : connectionTarget(entry);
}

export function connectorUnavailable(driver: INyalaNetworkTarget['driver']): string {
	return localize('nyala.connection.connectorUnavailable', "Enable the built-in {0} connector and use a runtime with {0} support.", networkDriverName(driver));
}

/** Parses whatever the storage service returned; malformed entries are dropped, not trusted. */
export function parseStoredProfiles(raw: string | undefined): INyalaStoredProfile[] {
	if (!raw) {
		return [];
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) {
		return [];
	}
	const profiles: INyalaStoredProfile[] = [];
	for (const entry of parsed) {
		if (typeof entry !== 'object' || entry === null) {
			continue;
		}
		const { profileId, displayName, driver, path, readOnly } = entry;
		if (typeof profileId !== 'string' || typeof displayName !== 'string') {
			continue;
		}
		try {
			const target = connectionTarget(driver === undefined ? { driver: 'sqlite', path, readOnly } : entry);
			profiles.push(storedProfile(profileId, displayName, target, entry));
		} catch {
			// A malformed profile must not prevent other profiles from loading.
		}
	}
	return profiles;
}

/** The `RUNTIME_LOST` a connect reports when the generation that answered stopped being current. */
function runtimeLostWhileConnecting(): INyalaRuntimeErrorObject {
	return {
		code: NYALA_ERROR_KINDS.RUNTIME_LOST.code,
		message: 'The runtime restarted while connecting.',
		data: { kind: NYALA_ERROR_KINDS.RUNTIME_LOST.kind, retryable: NYALA_ERROR_KINDS.RUNTIME_LOST.retryable },
	};
}

/**
 * Whether an error says the session itself no longer exists. Everything else — a protocol
 * mismatch, a timeout, a cancelled request, an IPC failure — leaves the session open.
 */
function isSessionGone(error: INyalaRuntimeErrorObject): boolean {
	return error.data.kind === 'INVALID_SESSION' || error.data.kind === 'RUNTIME_LOST';
}

/** A message safe to show and log when a rejection may be a structured error, an Error or a value. */
function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}
	const structured = asRuntimeError(error);
	if (structured) {
		return structured.data.safeDetail ?? structured.message;
	}
	const message = (error as { message?: unknown } | null)?.message;
	if (typeof message === 'string') {
		return message;
	}
	return typeof error === 'string' ? error : localize('nyala.connection.unknownError', 'The connection request failed.');
}
