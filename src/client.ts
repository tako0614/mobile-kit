import type {
  FetchLike,
  HostDiscovery,
  MobileAccountList,
  MobileAccountSummary,
  MobileBiometricPrompt,
  MobileConnectPayload,
  MobileCustomSignIn,
  MobileProductAdapter,
  MobileProductKind,
  MobileKnownHost,
  MobilePushNotification,
  MobilePushNotificationEventKind,
  MobilePushRegistration,
  MobileRetiredAccountScope,
  MobileRetiredScopeReason,
  MobileRoutePayload,
  MobileSession,
  MobileSessionUnlockOptions,
  NativeBridge,
} from "./types.ts";
import {
  beginMobileOidcSignIn,
  clearMobileAuthRequestIfStateMatches,
  completeMobileOidcSignIn,
  ensureFreshMobileSession,
  isOidcCallbackPayload,
  isOidcCallbackPayloadForAdapter,
  matchesPendingMobileAuthRedirect,
  MobileSessionRefreshError,
  mobileAuthRequestStorageKey,
  mobileSessionNeedsRefresh,
  refreshMobileSession,
  revokeMobileHostSession,
  revokeMobileOidcSession,
  signInWithMobilePassword,
} from "./auth.ts";
import {
  loadMobileAccounts,
  mobileAccountIdentity,
  readMobileAccountSessionWithRetirement,
  removeMobileAccountSession,
  removeMobileAccountSessionFor,
  saveMobileAccountSession,
  saveMobileAccountSessionWithEviction,
  setActiveMobileAccount,
} from "./accounts.ts";
import { deleteCredentialFromStores } from "./credential-store.ts";
import { discoverHost } from "./discovery.ts";
import {
  isTakosumiConnectCallbackUrl,
  parseMobileConnectInputWithOptions,
  parseMobileRouteInput,
  parseTakosumiConnectCallback,
} from "./handoff.ts";
import { requireMobileProductKey } from "./product-key.ts";
import {
  clearMobileKnownHosts,
  loadMobileKnownHosts,
  rememberMobileKnownHost,
  removeMobileKnownHost,
} from "./known-hosts.ts";
import {
  createFirstRunActions,
  createDirectDeployHref,
  createHostCenterHref,
  createMobileReturnUri,
  type FirstRunAction,
} from "./shell.ts";
import {
  isMobileAbortError,
  isRetryableMobileError,
  mobileErrorMessage,
} from "./error.ts";
import { parseTakosumiAppHandoffNonce } from "./contract/app-handoff.ts";
import {
  constantTimeStringEqual,
  createHandoffNonce,
  normalizeHostUrl,
  openMobileHostRoute,
  requireSecureWebUrl,
  type MobileHostRouteHandoff,
} from "./url.ts";

const HANDOFF_NONCE_TTL_MS = 30 * 60 * 1000;

interface PendingHandoffNonceRecord {
  readonly version?: 1;
  readonly nonce: string;
  readonly createdAt?: number;
  readonly expiresAt: number;
  readonly product?: MobileProductKind;
  readonly hostCenterOrigin?: string;
  readonly addingAccount?: boolean;
}

interface PendingRetryHandoffRecord {
  readonly version: 1;
  readonly hostUrl: string;
  readonly handoffNonce?: string;
  readonly setupTicket?: string;
  readonly product?: MobileProductKind;
  readonly runId?: string;
  readonly capsuleId?: string;
  readonly addingAccount?: boolean;
  readonly expiresAt: number;
}

export interface MobileClientState<Home = unknown> {
  readonly connectInput: string;
  readonly connectPayload?: MobileConnectPayload;
  /** True when the current discovered connect handoff matched our one-time nonce. */
  readonly roundtripVerified: boolean;
  /** Optional user-entered HTTPS origin overriding the default Host Center. */
  readonly hostCenterOriginOverride: string;
  readonly knownHosts: readonly MobileKnownHost[];
  /** Saved (host, account) sessions, most recently used first. */
  readonly accounts: readonly MobileAccountSummary[];
  /** Row id of the account whose session is active (or locked). */
  readonly activeAccountId?: string;
  /** True while the user connects another host without leaving the current one. */
  readonly addingAccount: boolean;
  readonly status: string;
  readonly discovery?: HostDiscovery;
  /** A validated URL whose discovery failed transiently and can be retried. */
  readonly connectionRetryHost?: string;
  /** The most recent host connection/discovery failure message, if any. */
  readonly connectionError?: string;
  readonly pendingRoute?: MobileRoutePayload;
  readonly session?: MobileSession;
  readonly lockedSession?: MobileSession;
  readonly signInLoading: boolean;
  readonly unlockLoading: boolean;
  readonly home?: Home;
  readonly homeStatus: string;
  readonly homeLoading: boolean;
  readonly pushRegistration?: MobilePushRegistration;
  readonly lastPushNotification?: MobilePushNotification;
  readonly pushStatus: string;
  readonly pushLoading: boolean;
}

export interface MobileClientCopy {
  readonly initialStatus?: string;
  readonly checkingStatus?: string;
  readonly discoveredStatus?: string;
  readonly connectFirstStatus?: string;
  readonly preparingSignInStatus?: string;
  readonly openingSignInStatus?: string;
  readonly signedInStatus?: string;
  readonly signInFailedStatus?: string;
  readonly sessionRestoredStatus?: string;
  readonly sessionLockedStatus?: string;
  /**
   * Published when the controller's {@link MobileClientController.start}
   * rejects — a generic startup failure, never the raw storage or bridge
   * exception text. The owning shell pairs it with an explicit retry.
   */
  readonly startupFailedStatus?: string;
  readonly sessionUnlockingStatus?: string;
  readonly sessionUnlockedStatus?: string;
  readonly sessionUnlockUnavailableStatus?: string;
  readonly sessionUnlockFailedStatus?: string;
  readonly unlockSessionLabel?: string;
  readonly signedOutStatus?: string;
  /**
   * Published when the product's
   * {@link CreateMobileClientControllerOptions.onAccountScopeRetired} cleanup
   * reports a failure after a real retirement. The scope is still retired;
   * this reports the separate cleanup failure instead of faking a purge.
   */
  readonly accountCleanupFailedStatus?: string;
  readonly qrFallbackStatus?: string;
  readonly urlFallbackStatus?: string;
  readonly homeLoadingStatus?: string;
  readonly homeReadyStatus?: string;
  readonly homeFailedStatus?: string;
  readonly pushRegisteringStatus?: string;
  readonly pushReadyStatus?: string;
  readonly pushUnavailableStatus?: string;
  readonly pushFailedStatus?: string;
  readonly pushTokenRefreshedStatus?: string;
  readonly pushNotificationReceivedStatus?: string;
  readonly pushNotificationTappedStatus?: string;
  readonly pushEventsFailedStatus?: string;
  readonly routePendingStatus?: string;
  readonly routeOpenedStatus?: string;
  readonly routeNeedsSessionStatus?: string;
  readonly routeFailedStatus?: string;
  readonly knownHostsLabel?: string;
  readonly knownHostRemovedStatus?: string;
  readonly knownHostsClearedStatus?: string;
  readonly accountSwitchedStatus?: string;
  readonly accountMissingStatus?: string;
  readonly addAccountStatus?: string;
  readonly alreadyConnectedStatus?: string;
  readonly roundtripVerifiedStatus?: string;
  readonly completingSignInStatus?: string;
  readonly signOutFailedStatus?: string;
  readonly knownHostsUpdateFailedStatus?: string;
}

export interface MobilePushRegistrationCallbackInput {
  readonly session: MobileSession;
  readonly registration: MobilePushRegistration;
}

export interface MobilePushNotificationCallbackInput {
  readonly session: MobileSession;
  readonly kind: MobilePushNotificationEventKind;
  readonly notification: MobilePushNotification;
}

export interface CreateMobileClientControllerOptions<Home = unknown> {
  readonly adapter: MobileProductAdapter;
  readonly nativeBridge: NativeBridge;
  readonly fetch?: FetchLike;
  /** Optional clock override for deterministic TTL verification in tests. */
  readonly now?: () => number;
  /** Overrides adapter.allowedConnectCallbackOrigins for this controller instance. */
  readonly allowedConnectCallbackOrigins?: readonly string[];
  /**
   * Explicitly allow `http://` loopback `host_url` targets inside strict
   * Takosumi connect callbacks (for local development only). Defaults to false.
   */
  readonly allowLoopbackConnectCallback?: boolean;
  /** Overrides adapter.oidcScopes for this controller instance. */
  readonly oidcScopes?: readonly string[];
  readonly loadHome?: (session: MobileSession) => Promise<Home>;
  readonly registerPush?: (
    input: MobilePushRegistrationCallbackInput,
  ) => Promise<void>;
  readonly unregisterPush?: (
    input: MobilePushRegistrationCallbackInput,
  ) => Promise<void>;
  readonly handlePushNotification?: (
    input: MobilePushNotificationCallbackInput,
  ) => Promise<void> | void;
  readonly openHostRoute?: MobileHostRouteHandoff;
  readonly sessionUnlock?: MobileSessionUnlockOptions;
  /**
   * Optional timeout bound (ms) for best-effort native cleanup (sign-out
   * revocation, push listener unlisten/registration). Defaults to 5000 ms.
   */
  readonly cleanupTimeoutMs?: number;
  readonly copy?: MobileClientCopy;
  readonly homeLabel?: string;
  /** A product sign-in for the hosts it claims; see {@link MobileCustomSignIn}. */
  readonly customSignIn?: MobileCustomSignIn;
  /**
   * Called once per saved-account scope the controller actually removes —
   * an explicit sign-out or a discarded invalid session — after the saved
   * row is gone. Never fires for transient teardown: `stop`, a session kept
   * after a transient refresh failure, home load errors, unlock retries, or
   * process exit all leave the scope (and product-owned recoverable state
   * keyed to it) alone. Runs detached: retirement never waits on product
   * cleanup, a throwing callback never keeps the user signed in, and its
   * failure is surfaced through the status stream
   * ({@link MobileClientCopy.accountCleanupFailedStatus}).
   */
  readonly onAccountScopeRetired?: (
    scope: MobileRetiredAccountScope,
  ) => Promise<void> | void;
}

export interface MobileClientActionResult {
  readonly focusInput?: boolean;
}

export interface MobileClientController<Home = unknown> {
  readonly actions: readonly FirstRunAction[];
  readonly getState: () => MobileClientState<Home>;
  readonly subscribe: (
    listener: (state: MobileClientState<Home>) => void,
  ) => () => void;
  readonly setConnectInput: (input: string) => void;
  readonly setHostCenterOriginOverride: (origin: string) => void;
  readonly start: () => Promise<void>;
  readonly stop: () => void;
  readonly handleLaunchPayload: (payload: string) => Promise<void>;
  readonly connect: () => Promise<void>;
  readonly connectWithInput: (input: string) => Promise<void>;
  readonly connectKnownHost: (hostUrl: string) => Promise<void>;
  readonly forgetKnownHost: (hostUrl: string) => Promise<void>;
  readonly clearKnownHosts: () => Promise<void>;
  readonly openHostCenter: (input?: {
    readonly hostCenterOrigin?: string;
  }) => Promise<void>;
  readonly startSignIn: () => Promise<MobileClientActionResult>;
  readonly completeSignIn: (callbackUrl: string) => Promise<void>;
  readonly signInWithPassword: (password: string) => Promise<void>;
  readonly unlockSession: () => Promise<void>;
  readonly refreshHome: (session?: MobileSession) => Promise<void>;
  /** Recover once from a read that rejected this exact active session. */
  readonly recoverHomeSession: (session: MobileSession) => Promise<void>;
  readonly registerPushNotifications: (
    session?: MobileSession,
  ) => Promise<void>;
  readonly signOut: () => Promise<void>;
  /** Make a saved account the active one (no new sign-in). */
  readonly switchAccount: (accountId: string) => Promise<void>;
  /** Signs out of one saved account: revokes its tokens and forgets it. */
  readonly signOutAccount: (accountId: string) => Promise<void>;
  /** Start connecting another host while keeping the current session. */
  readonly addAccount: () => void;
  readonly cancelAddAccount: () => void;
  readonly selectAction: (
    actionId: FirstRunAction["id"],
  ) => Promise<MobileClientActionResult>;
}

let globalHandoffSaveSequence = 0;
const persistedHandoffNonceSequences = new Map<string, number>();
interface SavedHandoffSnapshot {
  readonly sequence: number;
  readonly nonce: string;
  readonly raw: string;
}
const latestSavedHandoffByStorage = new WeakMap<
  object,
  Map<string, SavedHandoffSnapshot>
>();

function registerPersistedHandoffNonceSequence(nonce: string): number {
  const sequence = ++globalHandoffSaveSequence;
  if (persistedHandoffNonceSequences.size >= 512) {
    const oldest = persistedHandoffNonceSequences.keys().next().value;
    if (oldest !== undefined) {
      persistedHandoffNonceSequences.delete(oldest);
    }
  }
  persistedHandoffNonceSequences.set(nonce, sequence);
  return sequence;
}

function recordLatestSavedHandoff(
  storage: object,
  key: string,
  snapshot: SavedHandoffSnapshot,
): void {
  let byKey = latestSavedHandoffByStorage.get(storage);
  if (!byKey) {
    byKey = new Map<string, SavedHandoffSnapshot>();
    latestSavedHandoffByStorage.set(storage, byKey);
  }
  const existing = byKey.get(key);
  if (!existing || snapshot.sequence >= existing.sequence) {
    byKey.set(key, snapshot);
  }
}

function getLatestSavedHandoff(
  storage: object,
  key: string,
): SavedHandoffSnapshot | undefined {
  return latestSavedHandoffByStorage.get(storage)?.get(key);
}

function clearLatestSavedHandoffIf(
  storage: object,
  key: string,
  predicate: (snapshot: SavedHandoffSnapshot) => boolean,
): void {
  const byKey = latestSavedHandoffByStorage.get(storage);
  const existing = byKey?.get(key);
  if (existing && predicate(existing)) {
    byKey!.delete(key);
  }
}

async function restoreHandoffSnapshot(
  storage: NonNullable<NativeBridge["storage"]>,
  key: string,
  initialSnapshot: SavedHandoffSnapshot,
): Promise<void> {
  let target: SavedHandoffSnapshot | undefined = initialSnapshot;
  for (let pass = 0; pass < 4 && target; pass += 1) {
    const before = getLatestSavedHandoff(storage, key);
    if (before !== target) {
      target = before;
      if (!target) return;
    }
    await storage.set(key, target.raw).catch(() => undefined);
    const after = getLatestSavedHandoff(storage, key);
    if (after === target) return;
    if (!after) {
      // Cancelled or consumed while the restoration write was in flight:
      // remove the stale write so it never resurrects a cancelled nonce.
      await storage.delete(key).catch(() => undefined);
      const afterDelete = getLatestSavedHandoff(storage, key);
      if (!afterDelete) return;
      target = afterDelete;
      continue;
    }
    target = after;
  }
}

interface SharedPushOwnerRecord {
  committed: boolean;
  readonly onExternalDelete: () => void;
}
interface SharedPushKeyState {
  readonly owners: Map<symbol, SharedPushOwnerRecord>;
  readonly deferredCleanups: Array<() => void>;
}
const activePushOwnersByStore = new WeakMap<
  object,
  Map<string, SharedPushKeyState>
>();

function getOrCreateSharedPushKeyState(
  scope: object,
  key: string,
): SharedPushKeyState {
  let byKey = activePushOwnersByStore.get(scope);
  if (!byKey) {
    byKey = new Map<string, SharedPushKeyState>();
    activePushOwnersByStore.set(scope, byKey);
  }
  let state = byKey.get(key);
  if (!state) {
    state = {
      owners: new Map<symbol, SharedPushOwnerRecord>(),
      deferredCleanups: [],
    };
    byKey.set(key, state);
  }
  return state;
}

function claimSharedPushOwner(
  scope: object,
  key: string,
  ownerId: symbol,
  committed: boolean,
  onExternalDelete: () => void,
): void {
  const state = getOrCreateSharedPushKeyState(scope, key);
  state.owners.set(ownerId, { committed, onExternalDelete });
  if (committed) {
    state.deferredCleanups.length = 0;
  }
}

function releaseSharedPushOwner(
  scope: object,
  key: string,
  ownerId: symbol,
): void {
  const byKey = activePushOwnersByStore.get(scope);
  const state = byKey?.get(key);
  if (!state) return;
  state.owners.delete(ownerId);
  if (state.owners.size === 0) {
    const pendingCleanups = state.deferredCleanups.splice(0);
    byKey!.delete(key);
    for (const runCleanup of pendingCleanups) {
      runCleanup();
    }
  }
}

function deferOrSkipForOtherSharedPushOwner(
  scope: object,
  key: string,
  ownerId: symbol,
  deferredCleanup: () => void,
): boolean {
  const state = activePushOwnersByStore.get(scope)?.get(key);
  if (!state || state.owners.size === 0) return false;
  let hasOtherOwner = false;
  let hasCommittedOther = false;
  for (const [existingId, record] of state.owners) {
    if (existingId !== ownerId) {
      hasOtherOwner = true;
      if (record.committed) {
        hasCommittedOther = true;
        break;
      }
    }
  }
  if (!hasOtherOwner) return false;
  if (!hasCommittedOther) {
    state.deferredCleanups.push(deferredCleanup);
  }
  return true;
}

function notifyOtherSharedPushOwnersOfDelete(
  scope: object,
  key: string,
  ownerId: symbol,
): void {
  const state = activePushOwnersByStore.get(scope)?.get(key);
  if (!state) return;
  for (const [existingId, record] of [...state.owners.entries()]) {
    if (existingId !== ownerId) {
      record.onExternalDelete();
    }
  }
}

export function createMobileClientController<Home = unknown>(
  options: CreateMobileClientControllerOptions<Home>,
): MobileClientController<Home> {
  const signOutCleanupTimeoutMs = options.cleanupTimeoutMs ?? 5_000;
  const now = options.now ?? Date.now;
  const productKey = requireMobileProductKey(options.adapter.product);
  const handoffNonceStorageKey = `takos.mobile.handoff_nonce.${productKey}`;
  const handoffRetryStorageKey = `takos.mobile.handoff_retry.${productKey}`;
  const allowedConnectCallbackOrigins =
    options.allowedConnectCallbackOrigins ??
    options.adapter.allowedConnectCallbackOrigins;
  const actions = createFirstRunActions(options.adapter);
  const copy = createClientCopy(options);
  const listeners = new Set<(state: MobileClientState<Home>) => void>();
  let state: MobileClientState<Home> = {
    connectInput: "",
    roundtripVerified: false,
    hostCenterOriginOverride: "",
    knownHosts: [],
    accounts: [],
    addingAccount: false,
    status: copy.initialStatus,
    signInLoading: false,
    unlockLoading: false,
    homeStatus: "",
    homeLoading: false,
    pushStatus: "",
    pushLoading: false,
  };
  let pendingHandoffNonce: PendingHandoffNonceRecord | undefined;
  const consumedHandoffNonces = new Set<string>();
  let handoffStorageQueue: Promise<void> = Promise.resolve();
  let handoffLaunchGeneration = 0;
  let retryStorageGeneration = 0;
  let pendingRetryHandoff:
    | {
        readonly hostUrl: string;
        readonly handoffNonce?: string;
        readonly setupTicket?: string;
        readonly product?: MobileProductKind;
        readonly runId?: string;
        readonly capsuleId?: string;
        readonly addingAccount?: boolean;
        readonly expiresAt: number;
      }
    | undefined;
  let launchPayloadUnlisten: (() => void | Promise<void>) | undefined;
  let launchPayloadRemoval: Promise<void> | undefined;
  // A native registration can outlive stop() before returning its removal
  // handle. Serialize registration/retirement, including that late handle.
  let launchPayloadRegistration: Promise<void> = Promise.resolve();
  let startLifecycleEpoch = 0;
  let pushEventUnlisteners: Array<() => void | Promise<void>> = [];
  const unsettledPushUnlisteners = new Set<Promise<void>>();
  let pushListenerQueue: Promise<void> = Promise.resolve();
  let sessionLifecycleEpoch = 0;
  let activeSessionCommitEpoch: number | undefined;
  let sessionActivationAttempt = 0;
  let pendingActivatingAccountId: string | undefined;
  let sessionStorageQueue: Promise<void> = Promise.resolve();
  const inFlightRefreshes = new Map<string, Promise<MobileSession>>();
  let pushOperationQueue: Promise<void> = Promise.resolve();
  let pushRegistrationGeneration = 0;
  interface PusherOwnershipEntry {
    committedGen?: number;
    committedEpoch?: number;
    readonly pendingGens: Map<number, number>;
    readonly pendingNeedsReapply: Set<number>;
    deferredLateGen?: number;
    deferredLateTarget?: {
      readonly session: MobileSession;
      readonly registration: MobilePushRegistration;
    };
  }
  const pusherOwnership = new Map<string, PusherOwnershipEntry>();
  const controllerPushOwnerId = Symbol("mobile-client-push-owner");
  const pushOwnerScope: object =
    options.nativeBridge.storage ??
    options.nativeBridge.secureStore ??
    options.nativeBridge;
  const ownedSharedPushKeys = new Set<string>();
  let connectionEpoch = 0;
  let externalConnectionEpoch = 0;
  let signOutGeneration = 0;
  let connectionAbortController: AbortController | undefined;
  let routeOperationEpoch = 0;
  let launchDispatchGeneration = 0;
  let inFlightRoute:
    | { readonly route: MobileRoutePayload; readonly routeEpoch: number }
    | undefined;
  let pendingRouteOriginHostUrl: string | undefined;
  let signInOperationEpoch = 0;
  let activeSignInEpoch: number | undefined;
  let unlockOperationEpoch = 0;
  let activeUnlockEpoch: number | undefined;
  const unlockedAccountIds = new Set<string>();
  let started = false;

  function advanceConnectionEpoch(
    source: "external" | "startup-drain" = "external",
  ): number {
    connectionEpoch += 1;
    if (source === "external") {
      externalConnectionEpoch += 1;
    }
    return connectionEpoch;
  }

  function rememberConsumedHandoffNonce(nonce: string | undefined): void {
    if (!nonce) return;
    if (consumedHandoffNonces.size >= 256) {
      consumedHandoffNonces.clear();
    }
    consumedHandoffNonces.add(nonce);
  }

  function pushOwnershipKey(
    session: MobileSession,
    registration: MobilePushRegistration,
  ): string {
    let normalizedHost = session.hostUrl;
    try {
      normalizedHost = normalizeHostUrl(session.hostUrl);
    } catch {
      normalizedHost = session.hostUrl;
    }
    return JSON.stringify([
      normalizedHost,
      session.accountId ?? "",
      session.product,
      registration.provider ?? "",
      registration.environment ?? "",
      registration.token,
    ]);
  }

  function getOrCreatePusherEntry(key: string): PusherOwnershipEntry {
    let entry = pusherOwnership.get(key);
    if (!entry) {
      entry = {
        pendingGens: new Map<number, number>(),
        pendingNeedsReapply: new Set<number>(),
      };
      pusherOwnership.set(key, entry);
    }
    return entry;
  }

  function prunePusherEntry(key: string): void {
    const entry = pusherOwnership.get(key);
    if (
      entry &&
      entry.committedGen === undefined &&
      entry.pendingGens.size === 0 &&
      entry.pendingNeedsReapply.size === 0 &&
      entry.deferredLateGen === undefined
    ) {
      pusherOwnership.delete(key);
    }
  }

  function isPusherActivelyCommitted(
    key: string,
    entry: PusherOwnershipEntry | undefined,
  ): boolean {
    if (!entry || entry.committedGen === undefined) return false;
    if (
      entry.committedEpoch !== sessionLifecycleEpoch ||
      activeSessionCommitEpoch === sessionLifecycleEpoch
    ) {
      return false;
    }
    if (!state.session || !state.pushRegistration) return false;
    return pushOwnershipKey(state.session, state.pushRegistration) === key;
  }

  function hasNewerActivePendingPusher(
    entry: PusherOwnershipEntry | undefined,
    generation: number,
  ): boolean {
    if (!entry) return false;
    if (activeSessionCommitEpoch === sessionLifecycleEpoch) return false;
    for (const [pendingGen, pendingEpoch] of entry.pendingGens) {
      if (
        pendingGen > generation &&
        pendingGen === pushRegistrationGeneration &&
        pendingEpoch === sessionLifecycleEpoch
      ) {
        return true;
      }
    }
    return false;
  }

  function markActivePendingPushersForReapply(
    entry: PusherOwnershipEntry,
    deleteGen: number,
  ): boolean {
    if (activeSessionCommitEpoch === sessionLifecycleEpoch) return false;
    let marked = false;
    for (const [pendingGen, pendingEpoch] of entry.pendingGens) {
      if (
        pendingGen > deleteGen &&
        pendingGen === pushRegistrationGeneration &&
        pendingEpoch === sessionLifecycleEpoch
      ) {
        entry.pendingNeedsReapply.add(pendingGen);
        marked = true;
      }
    }
    return marked;
  }

  function consumePendingNeedsReapply(
    session: MobileSession,
    registration: MobilePushRegistration,
    generation: number,
  ): boolean {
    const key = pushOwnershipKey(session, registration);
    const entry = pusherOwnership.get(key);
    if (!entry) return false;
    return entry.pendingNeedsReapply.delete(generation);
  }

  function handleExternalPushDeleteForKey(key: string): void {
    void enqueuePushOperation(async () => {
      const entry = pusherOwnership.get(key);
      if (!entry || !options.registerPush) return;
      if (markActivePendingPushersForReapply(entry, 0)) {
        return;
      }
      if (
        entry.committedGen === undefined ||
        !isPusherActivelyCommitted(key, entry) ||
        !state.session ||
        !state.pushRegistration
      ) {
        return;
      }
      if (entry.committedGen !== pushRegistrationGeneration) {
        entry.committedGen = undefined;
        entry.committedEpoch = undefined;
        prunePusherEntry(key);
        releaseSharedPushOwnershipIfIdle(key);
        publish({ pushRegistration: undefined });
        return;
      }
      await reapplyActivePushRegistration(
        state.session,
        state.pushRegistration,
        sessionLifecycleEpoch,
      );
    });
  }

  function claimSharedPushOwnership(key: string, committed: boolean): void {
    ownedSharedPushKeys.add(key);
    claimSharedPushOwner(pushOwnerScope, key, controllerPushOwnerId, committed, () => {
      handleExternalPushDeleteForKey(key);
    });
  }

  function releaseSharedPushOwnershipIfIdle(key: string): void {
    const entry = pusherOwnership.get(key);
    if (
      isPusherActivelyCommitted(key, entry) ||
      hasNewerActivePendingPusher(entry, 0)
    ) {
      return;
    }
    ownedSharedPushKeys.delete(key);
    releaseSharedPushOwner(pushOwnerScope, key, controllerPushOwnerId);
  }

  function releaseAllSharedPushOwnership(): void {
    for (const key of ownedSharedPushKeys) {
      releaseSharedPushOwner(pushOwnerScope, key, controllerPushOwnerId);
    }
    ownedSharedPushKeys.clear();
  }

  function deferOrSkipIfOwnedByAnotherController(
    key: string,
    session: MobileSession,
    registration: MobilePushRegistration,
    generation: number,
  ): boolean {
    return deferOrSkipForOtherSharedPushOwner(
      pushOwnerScope,
      key,
      controllerPushOwnerId,
      () => {
        void enqueuePushOperation(async () => {
          const entry = pusherOwnership.get(key);
          if (
            isPusherActivelyCommitted(key, entry) ||
            hasNewerActivePendingPusher(entry, generation)
          ) {
            return;
          }
          if (
            deferOrSkipIfOwnedByAnotherController(
              key,
              session,
              registration,
              generation,
            )
          ) {
            return;
          }
          await unregisterPushBestEffort(session, registration, generation);
        });
      },
    );
  }

  function clearPendingPusherAttempt(
    session: MobileSession,
    registration: MobilePushRegistration,
    generation: number,
  ): void {
    const key = pushOwnershipKey(session, registration);
    const entry = pusherOwnership.get(key);
    if (!entry) return;
    entry.pendingGens.delete(generation);
    entry.pendingNeedsReapply.delete(generation);
    prunePusherEntry(key);
    releaseSharedPushOwnershipIfIdle(key);
  }

  function beginPendingPusher(
    session: MobileSession,
    registration: MobilePushRegistration,
    generation: number,
    epoch: number,
  ): void {
    const key = pushOwnershipKey(session, registration);
    getOrCreatePusherEntry(key).pendingGens.set(generation, epoch);
    claimSharedPushOwnership(
      key,
      isPusherActivelyCommitted(key, pusherOwnership.get(key)),
    );
  }

  function commitPusherOwnership(
    session: MobileSession,
    registration: MobilePushRegistration,
    generation: number,
    epoch: number,
  ): void {
    const key = pushOwnershipKey(session, registration);
    const entry = getOrCreatePusherEntry(key);
    entry.pendingGens.delete(generation);
    entry.pendingNeedsReapply.delete(generation);
    entry.committedGen = generation;
    entry.committedEpoch = epoch;
    entry.deferredLateGen = undefined;
    entry.deferredLateTarget = undefined;
    claimSharedPushOwnership(key, true);
  }

  async function flushOrphanedDeferredPushers(): Promise<void> {
    const targets: Array<{
      readonly key: string;
      readonly session: MobileSession;
      readonly registration: MobilePushRegistration;
      readonly generation: number;
    }> = [];
    for (const [key, entry] of [...pusherOwnership.entries()]) {
      if (
        entry.deferredLateGen !== undefined &&
        entry.deferredLateTarget !== undefined &&
        !isPusherActivelyCommitted(key, entry) &&
        !hasNewerActivePendingPusher(entry, entry.deferredLateGen)
      ) {
        targets.push({
          key,
          session: entry.deferredLateTarget.session,
          registration: entry.deferredLateTarget.registration,
          generation: entry.deferredLateGen,
        });
        entry.deferredLateGen = undefined;
        entry.deferredLateTarget = undefined;
        prunePusherEntry(key);
      }
    }
    for (const target of targets) {
      if (
        deferOrSkipIfOwnedByAnotherController(
          target.key,
          target.session,
          target.registration,
          target.generation,
        )
      ) {
        continue;
      }
      await unregisterPushBestEffort(
        target.session,
        target.registration,
        target.generation,
      );
    }
  }

  async function handleStalePusherSuccess(
    session: MobileSession,
    registration: MobilePushRegistration,
    generation: number,
  ): Promise<void> {
    const key = pushOwnershipKey(session, registration);
    const entry = pusherOwnership.get(key);
    entry?.pendingGens.delete(generation);
    entry?.pendingNeedsReapply.delete(generation);
    if (isPusherActivelyCommitted(key, entry)) {
      prunePusherEntry(key);
      return;
    }
    if (hasNewerActivePendingPusher(entry, generation)) {
      const targetEntry = getOrCreatePusherEntry(key);
      if (
        targetEntry.deferredLateGen === undefined ||
        generation > targetEntry.deferredLateGen
      ) {
        targetEntry.deferredLateGen = generation;
        targetEntry.deferredLateTarget = { session, registration };
      }
      return;
    }
    if (entry) {
      if (
        entry.committedGen !== undefined &&
        !isPusherActivelyCommitted(key, entry)
      ) {
        entry.committedGen = undefined;
        entry.committedEpoch = undefined;
      }
      if (
        entry.deferredLateGen !== undefined &&
        entry.deferredLateGen <= generation
      ) {
        entry.deferredLateGen = undefined;
        entry.deferredLateTarget = undefined;
      }
      prunePusherEntry(key);
    }
    releaseSharedPushOwnershipIfIdle(key);
    if (
      deferOrSkipIfOwnedByAnotherController(
        key,
        session,
        registration,
        generation,
      )
    ) {
      return;
    }
    await unregisterPushBestEffort(session, registration, generation);
  }

  async function handleFailedPusherAttempt(
    session: MobileSession,
    registration: MobilePushRegistration,
    generation: number,
  ): Promise<void> {
    const key = pushOwnershipKey(session, registration);
    const entry = pusherOwnership.get(key);
    if (!entry) return;
    entry.pendingGens.delete(generation);
    const neededReapply = entry.pendingNeedsReapply.delete(generation);
    if (
      neededReapply &&
      generation === pushRegistrationGeneration &&
      isPusherActivelyCommitted(key, entry) &&
      state.session &&
      state.pushRegistration
    ) {
      await reapplyActivePushRegistration(
        state.session,
        state.pushRegistration,
        sessionLifecycleEpoch,
      );
      return;
    }
    if (
      entry.deferredLateGen !== undefined &&
      entry.deferredLateTarget !== undefined &&
      !isPusherActivelyCommitted(key, entry) &&
      !hasNewerActivePendingPusher(entry, entry.deferredLateGen)
    ) {
      const lateTarget = entry.deferredLateTarget;
      const lateGen = entry.deferredLateGen;
      entry.deferredLateGen = undefined;
      entry.deferredLateTarget = undefined;
      prunePusherEntry(key);
      releaseSharedPushOwnershipIfIdle(key);
      if (
        deferOrSkipIfOwnedByAnotherController(
          key,
          lateTarget.session,
          lateTarget.registration,
          lateGen,
        )
      ) {
        return;
      }
      await unregisterPushBestEffort(
        lateTarget.session,
        lateTarget.registration,
        lateGen,
      );
      return;
    }
    prunePusherEntry(key);
    releaseSharedPushOwnershipIfIdle(key);
  }

  async function unregisterPusherIfUnowned(
    session: MobileSession,
    registration: MobilePushRegistration,
    deleteGen: number,
  ): Promise<void> {
    const key = pushOwnershipKey(session, registration);
    const entry = pusherOwnership.get(key);
    if (
      (isPusherActivelyCommitted(key, entry) &&
        entry!.committedGen !== undefined &&
        entry!.committedGen > deleteGen) ||
      hasNewerActivePendingPusher(entry, deleteGen)
    ) {
      return;
    }
    if (entry) {
      entry.committedGen = undefined;
      entry.committedEpoch = undefined;
      if (
        entry.deferredLateGen !== undefined &&
        entry.deferredLateGen <= deleteGen
      ) {
        entry.deferredLateGen = undefined;
        entry.deferredLateTarget = undefined;
      }
      prunePusherEntry(key);
    }
    releaseSharedPushOwnershipIfIdle(key);
    if (
      deferOrSkipIfOwnedByAnotherController(
        key,
        session,
        registration,
        deleteGen,
      )
    ) {
      return;
    }
    await unregisterPushBestEffort(session, registration, deleteGen);
  }

  function publish(next: Partial<MobileClientState<Home>>) {
    if ("pendingRoute" in next && next.pendingRoute === undefined) {
      pendingRouteOriginHostUrl = undefined;
    }
    state = { ...state, ...next };
    const snapshot = controller.getState();
    for (const listener of listeners) listener(snapshot);
  }

  function enqueueHandoffStorage<Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const queued = handoffStorageQueue.then(operation, operation);
    handoffStorageQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  async function savePendingHandoffNonce(input: {
    readonly nonce: string;
    readonly hostCenterOrigin: string;
    readonly addingAccount: boolean;
    readonly generation: number;
    readonly sequence: number;
  }): Promise<boolean> {
    return await enqueueHandoffStorage(async () => {
      if (input.generation !== handoffLaunchGeneration) return false;
      const createdAt = now();
      const record: PendingHandoffNonceRecord = {
        version: 1,
        nonce: input.nonce,
        createdAt,
        expiresAt: createdAt + HANDOFF_NONCE_TTL_MS,
        product: options.adapter.product,
        hostCenterOrigin: input.hostCenterOrigin,
        addingAccount: input.addingAccount,
      };
      const raw = JSON.stringify(record);
      const storage = options.nativeBridge.storage;
      if (storage) {
        await storage.set(handoffNonceStorageKey, raw);
        const existingLatest = getLatestSavedHandoff(
          storage,
          handoffNonceStorageKey,
        );
        if (existingLatest && existingLatest.sequence > input.sequence) {
          // A newer nonce was already persisted while our delayed set() was in
          // flight; restore that newer record instead of leaving stale data.
          await restoreHandoffSnapshot(
            storage,
            handoffNonceStorageKey,
            existingLatest,
          );
          if (input.generation !== handoffLaunchGeneration) {
            rememberConsumedHandoffNonce(input.nonce);
            return false;
          }
        } else {
          recordLatestSavedHandoff(storage, handoffNonceStorageKey, {
            sequence: input.sequence,
            nonce: input.nonce,
            raw,
          });
        }
      }
      if (input.generation !== handoffLaunchGeneration) {
        rememberConsumedHandoffNonce(input.nonce);
        await clearPendingHandoffNonceLocked(input.nonce, input.sequence);
        return false;
      }
      pendingHandoffNonce = record;
      return true;
    });
  }

  async function readStoredHandoffNonceState(): Promise<{
    readonly present: boolean;
    readonly nonce?: string;
  }> {
    if (!options.nativeBridge.storage) return { present: false };
    try {
      const raw = await options.nativeBridge.storage.get(
        handoffNonceStorageKey,
      );
      if (raw === undefined) return { present: false };
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (isPlainRecord(parsed)) {
          return {
            present: true,
            nonce: parseTakosumiAppHandoffNonce(parsed.nonce),
          };
        }
      } catch {
        // Corrupt persisted record can still be cleared.
      }
      return { present: true };
    } catch {
      return { present: true };
    }
  }

  function isStoredHandoffNonceProtected(
    storedNonce: string | undefined,
    expectedNonce: string | undefined,
    maxSequence: number | undefined,
  ): boolean {
    if (!storedNonce) return false;
    if (
      expectedNonce !== undefined &&
      !constantTimeStringEqual(storedNonce, expectedNonce)
    ) {
      return true;
    }
    if (maxSequence !== undefined) {
      const storedSequence = persistedHandoffNonceSequences.get(storedNonce);
      if (storedSequence !== undefined && storedSequence > maxSequence) {
        return true;
      }
    }
    return false;
  }

  async function clearPendingHandoffNonceLocked(
    expectedNonce?: string,
    maxSequence?: number,
  ): Promise<boolean> {
    const clearStartedSequence = globalHandoffSaveSequence;
    const storage = options.nativeBridge.storage;
    const isProtectedLatest = (snapshot: SavedHandoffSnapshot): boolean =>
      isStoredHandoffNonceProtected(
        snapshot.nonce,
        expectedNonce,
        maxSequence,
      ) || snapshot.sequence > clearStartedSequence;
    const restoreProtectedLatestIfOverwritten = async (): Promise<boolean> => {
      if (!storage) return false;
      const latest = getLatestSavedHandoff(storage, handoffNonceStorageKey);
      if (!latest || !isProtectedLatest(latest)) return false;
      const after = await readStoredHandoffNonceState();
      if (!after.present || after.nonce !== latest.nonce) {
        await restoreHandoffSnapshot(storage, handoffNonceStorageKey, latest);
      }
      return true;
    };
    if (
      expectedNonce !== undefined &&
      pendingHandoffNonce &&
      !constantTimeStringEqual(pendingHandoffNonce.nonce, expectedNonce)
    ) {
      return true;
    }
    const stored = await readStoredHandoffNonceState();
    const clearedNonce =
      expectedNonce ?? pendingHandoffNonce?.nonce ?? stored.nonce;
    if (
      expectedNonce === undefined ||
      !pendingHandoffNonce ||
      constantTimeStringEqual(pendingHandoffNonce.nonce, expectedNonce)
    ) {
      pendingHandoffNonce = undefined;
    }
    if (
      isStoredHandoffNonceProtected(stored.nonce, expectedNonce, maxSequence)
    ) {
      rememberConsumedHandoffNonce(expectedNonce);
      return true;
    }
    if (await restoreProtectedLatestIfOverwritten()) {
      rememberConsumedHandoffNonce(expectedNonce);
      return true;
    }
    rememberConsumedHandoffNonce(clearedNonce);
    if (storage) {
      clearLatestSavedHandoffIf(
        storage,
        handoffNonceStorageKey,
        (snapshot) => !isProtectedLatest(snapshot),
      );
    }
    if (!stored.present) {
      return true;
    }
    try {
      await storage?.delete(handoffNonceStorageKey);
      await restoreProtectedLatestIfOverwritten();
      return true;
    } catch {
      if (await restoreProtectedLatestIfOverwritten()) {
        return false;
      }
      // If storage.delete fails transiently (including when a store removes
      // the in-memory entry before a failing disk save()), neutralize the
      // persisted record with a cancelled tombstone unless a newer nonce
      // replaced it, so a cold start cannot replay the cancelled nonce. Still
      // return false so single-use consumption fails closed.
      const currentStored = await readStoredHandoffNonceState();
      if (
        !isStoredHandoffNonceProtected(
          currentStored.nonce,
          expectedNonce,
          maxSequence,
        )
      ) {
        await storage
          ?.set(
            handoffNonceStorageKey,
            JSON.stringify({ version: 1, cancelled: true }),
          )
          .catch(() => undefined);
        await restoreProtectedLatestIfOverwritten();
      }
      return false;
    }
  }

  async function clearPendingHandoffNonce(
    expectedNonce?: string,
    maxSequence?: number,
  ) {
    await enqueueHandoffStorage(() =>
      clearPendingHandoffNonceLocked(expectedNonce, maxSequence),
    );
  }

  function parsePersistedHandoffRecord(
    raw: string,
  ): PendingHandoffNonceRecord | undefined {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return undefined;
    }
    if (!isPlainRecord(parsed)) return undefined;
    const parsedNonce = parseTakosumiAppHandoffNonce(parsed.nonce);
    if (
      !parsedNonce ||
      typeof parsed.expiresAt !== "number" ||
      !Number.isFinite(parsed.expiresAt)
    ) {
      return undefined;
    }
    let createdAt: number | undefined;
    if (parsed.createdAt !== undefined) {
      if (
        typeof parsed.createdAt !== "number" ||
        !Number.isFinite(parsed.createdAt) ||
        parsed.expiresAt < parsed.createdAt ||
        parsed.expiresAt - parsed.createdAt > HANDOFF_NONCE_TTL_MS
      ) {
        return undefined;
      }
      createdAt = parsed.createdAt;
    }
    if (
      parsed.product !== undefined &&
      parsed.product !== options.adapter.product
    ) {
      return undefined;
    }
    let hostCenterOrigin: string | undefined;
    if (parsed.hostCenterOrigin !== undefined) {
      if (typeof parsed.hostCenterOrigin !== "string") return undefined;
      try {
        const originUrl = requireSecureWebUrl(
          parsed.hostCenterOrigin,
          "Host Center origin",
        );
        hostCenterOrigin = originUrl.origin;
      } catch {
        return undefined;
      }
    }
    const addingAccount =
      typeof parsed.addingAccount === "boolean"
        ? parsed.addingAccount
        : undefined;
    return {
      version: 1,
      nonce: parsedNonce,
      ...(createdAt !== undefined ? { createdAt } : {}),
      expiresAt: parsed.expiresAt,
      product: options.adapter.product,
      ...(hostCenterOrigin ? { hostCenterOrigin } : {}),
      ...(addingAccount !== undefined ? { addingAccount } : {}),
    };
  }

  async function loadPendingHandoffNonceLocked(): Promise<
    PendingHandoffNonceRecord | undefined
  > {
    let record = pendingHandoffNonce;
    if (!record) {
      let raw: string | undefined;
      try {
        raw = await options.nativeBridge.storage?.get(handoffNonceStorageKey);
      } catch {
        return undefined;
      }
      if (raw) {
        record = parsePersistedHandoffRecord(raw);
        if (!record) {
          if (!pendingHandoffNonce) {
            await clearPendingHandoffNonceLocked();
          }
          return undefined;
        }
      }
    }
    if (!record) return undefined;
    if (now() > record.expiresAt) {
      await clearPendingHandoffNonceLocked(record.nonce);
      return undefined;
    }
    return record;
  }

  async function peekMatchingHandoffRecord(
    candidate: string | undefined,
  ): Promise<PendingHandoffNonceRecord | undefined> {
    if (!candidate) return undefined;
    return await enqueueHandoffStorage(async () => {
      if (consumedHandoffNonces.has(candidate)) return undefined;
      const pending = await loadPendingHandoffNonceLocked();
      if (!pending) return undefined;
      return constantTimeStringEqual(pending.nonce, candidate)
        ? pending
        : undefined;
    });
  }

  async function consumeMatchingHandoffNonce(
    candidate: string | undefined,
    expectedConnectEpoch?: number,
  ): Promise<{ readonly verified: boolean; readonly addingAccount?: boolean }> {
    if (!candidate) return { verified: false };
    return await enqueueHandoffStorage(async () => {
      if (
        expectedConnectEpoch !== undefined &&
        expectedConnectEpoch !== connectionEpoch
      ) {
        return { verified: false };
      }
      if (consumedHandoffNonces.has(candidate)) {
        return { verified: false };
      }
      const pending = await loadPendingHandoffNonceLocked();
      if (!pending) return { verified: false };
      if (!constantTimeStringEqual(pending.nonce, candidate)) {
        return { verified: false };
      }
      const deleted = await clearPendingHandoffNonceLocked(pending.nonce);
      if (consumedHandoffNonces.size >= 256) {
        consumedHandoffNonces.clear();
      }
      consumedHandoffNonces.add(pending.nonce);
      if (!deleted) {
        // Fail closed when single-use consumption could not be persisted so
        // a restart cannot replay the same nonce.
        return { verified: false };
      }
      return {
        verified: true,
        ...(pending.addingAccount ? { addingAccount: true } : {}),
      };
    });
  }

  async function savePendingRetryHandoff(
    entry: Omit<NonNullable<typeof pendingRetryHandoff>, "expiresAt"> & {
      readonly expiresAt?: number;
    },
    expectedConnectEpoch?: number,
  ) {
    const generation = ++retryStorageGeneration;
    const expiresAt = entry.expiresAt ?? now() + HANDOFF_NONCE_TTL_MS;
    const storedEntry: NonNullable<typeof pendingRetryHandoff> = {
      ...entry,
      expiresAt,
    };
    if (
      expectedConnectEpoch === undefined ||
      expectedConnectEpoch === connectionEpoch
    ) {
      pendingRetryHandoff = storedEntry;
    }
    await enqueueHandoffStorage(async () => {
      if (
        generation !== retryStorageGeneration ||
        (expectedConnectEpoch !== undefined &&
          expectedConnectEpoch !== connectionEpoch)
      ) {
        return;
      }
      const record: PendingRetryHandoffRecord = {
        version: 1,
        ...storedEntry,
      };
      try {
        await options.nativeBridge.storage?.set(
          handoffRetryStorageKey,
          JSON.stringify(record),
        );
      } catch {
        // Best-effort retry context persistence across OS restarts.
      }
    });
  }

  async function clearPendingRetryHandoff() {
    const generation = ++retryStorageGeneration;
    pendingRetryHandoff = undefined;
    await enqueueHandoffStorage(async () => {
      if (generation !== retryStorageGeneration) return;
      try {
        await options.nativeBridge.storage?.delete(handoffRetryStorageKey);
      } catch {
        // Best-effort cleanup of retry metadata.
      }
    });
  }

  async function restorePendingRetryHandoff(): Promise<
    PendingRetryHandoffRecord | undefined
  > {
    const generation = retryStorageGeneration;
    return await enqueueHandoffStorage(async () => {
      if (generation !== retryStorageGeneration) return undefined;
      let raw: string | undefined;
      try {
        raw = await options.nativeBridge.storage?.get(handoffRetryStorageKey);
      } catch {
        return undefined;
      }
      if (!raw || generation !== retryStorageGeneration) return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        await options.nativeBridge.storage
          ?.delete(handoffRetryStorageKey)
          .catch(() => undefined);
        return undefined;
      }
      if (
        !isPlainRecord(parsed) ||
        parsed.version !== 1 ||
        typeof parsed.hostUrl !== "string" ||
        typeof parsed.expiresAt !== "number" ||
        !Number.isFinite(parsed.expiresAt) ||
        now() > parsed.expiresAt
      ) {
        await options.nativeBridge.storage
          ?.delete(handoffRetryStorageKey)
          .catch(() => undefined);
        return undefined;
      }
      let hostUrl: string;
      try {
        hostUrl = normalizeHostUrl(parsed.hostUrl);
      } catch {
        await options.nativeBridge.storage
          ?.delete(handoffRetryStorageKey)
          .catch(() => undefined);
        return undefined;
      }
      const handoffNonce =
        parsed.handoffNonce !== undefined
          ? parseTakosumiAppHandoffNonce(parsed.handoffNonce)
          : undefined;
      const setupTicket =
        typeof parsed.setupTicket === "string" ? parsed.setupTicket : undefined;
      const product =
        typeof parsed.product === "string"
          ? (parsed.product as MobileProductKind)
          : undefined;
      const runId = typeof parsed.runId === "string" ? parsed.runId : undefined;
      const capsuleId =
        typeof parsed.capsuleId === "string" ? parsed.capsuleId : undefined;
      const addingAccount =
        typeof parsed.addingAccount === "boolean"
          ? parsed.addingAccount
          : undefined;
      const restored: PendingRetryHandoffRecord = {
        version: 1,
        hostUrl,
        ...(handoffNonce ? { handoffNonce } : {}),
        ...(setupTicket ? { setupTicket } : {}),
        ...(product ? { product } : {}),
        ...(runId ? { runId } : {}),
        ...(capsuleId ? { capsuleId } : {}),
        ...(addingAccount !== undefined ? { addingAccount } : {}),
        expiresAt: parsed.expiresAt,
      };
      if (generation !== retryStorageGeneration) return undefined;
      pendingRetryHandoff = {
        hostUrl: restored.hostUrl,
        ...(restored.handoffNonce
          ? { handoffNonce: restored.handoffNonce }
          : {}),
        ...(restored.setupTicket ? { setupTicket: restored.setupTicket } : {}),
        ...(restored.product ? { product: restored.product } : {}),
        ...(restored.runId ? { runId: restored.runId } : {}),
        ...(restored.capsuleId ? { capsuleId: restored.capsuleId } : {}),
        ...(restored.addingAccount !== undefined
          ? { addingAccount: restored.addingAccount }
          : {}),
        expiresAt: restored.expiresAt,
      };
      return restored;
    });
  }

  async function retireInvalidatedSession(
    error: unknown,
    expectedEpoch: number,
    failed: MobileSession,
    keepActiveSession: boolean,
  ) {
    if (expectedEpoch !== sessionLifecycleEpoch) return;
    if (!keepActiveSession) {
      const epoch = invalidateSessionLifecycle();
      await stopPushEventListeners();
      await enqueuePushOperation(async () => {
        await flushOrphanedDeferredPushers();
      });
      const outcome = await enqueueSessionStorageOperation(async () => {
        const before = await loadAccountList();
        if (epoch !== sessionLifecycleEpoch) return undefined;
        const after = await removeMobileAccountSessionFor({
          adapter: options.adapter,
          nativeBridge: options.nativeBridge,
          session: failed,
        });
        return { list: after, retired: removedAccountRows(before, after) };
      });
      if (!outcome) return;
      const { list, retired } = outcome;
      notifyAccountScopesRetired(retired, "session-invalidated");
      if (epoch !== sessionLifecycleEpoch) return;
      publish({
        ...accountListState(list),
        session: undefined,
        lockedSession: undefined,
        unlockLoading: false,
        home: undefined,
        homeStatus: "",
        homeLoading: false,
        pushRegistration: undefined,
        lastPushNotification: undefined,
        pushStatus: "",
        pushLoading: false,
        status: mobileErrorMessage(error, copy.signInFailedStatus),
      });
      return;
    }
    const outcome = await enqueueSessionStorageOperation(async () => {
      const before = await loadAccountList();
      if (expectedEpoch !== sessionLifecycleEpoch) return undefined;
      const after = await removeMobileAccountSessionFor({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
        session: failed,
      });
      return { list: after, retired: removedAccountRows(before, after) };
    });
    if (!outcome) return;
    const { list, retired } = outcome;
    notifyAccountScopesRetired(retired, "session-invalidated");
    if (expectedEpoch !== sessionLifecycleEpoch) return;
    publish({
      ...accountListState(list),
      status: mobileErrorMessage(error, copy.signInFailedStatus),
    });
  }

  async function freshenSession(
    next: MobileSession,
    expectedEpoch: number,
    force = false,
    keepActiveSessionOnFailure = false,
    isStillOwner: () => boolean = () => expectedEpoch === sessionLifecycleEpoch,
  ): Promise<MobileSession> {
    if (!force && !mobileSessionNeedsRefresh(next)) {
      return next;
    }
    const refreshKey = `${mobileAccountIdentity(next)}\u0000${next.refreshToken ?? ""}\u0000${force ? "1" : "0"}`;
    let shared = inFlightRefreshes.get(refreshKey);
    if (!shared) {
      const refresh = force ? refreshMobileSession : ensureFreshMobileSession;
      shared = (async () => {
        const session = await refresh({
          adapter: options.adapter,
          nativeBridge: options.nativeBridge,
          session: next,
          persistSession: false,
          fetch: options.fetch,
        });
        // The issuer rotated the refresh token, so the new tokens are kept for
        // that account only if the stored session still holds the exact refresh
        // token we refreshed (so a late refresh never overwrites a newer OIDC
        // sign-in or revives a signed-out account).
        if (session !== next) {
          await persistRefreshedSession(session, next.refreshToken);
        }
        return session;
      })();
      inFlightRefreshes.set(refreshKey, shared);
      void shared
        .catch(() => undefined)
        .finally(() => {
          if (inFlightRefreshes.get(refreshKey) === shared) {
            inFlightRefreshes.delete(refreshKey);
          }
        });
    }
    try {
      return await shared;
    } catch (error) {
      if (!isStillOwner()) {
        throw error;
      }
      const definitiveInvalidation = isDefinitiveSessionRefreshInvalidation(
        error,
        force,
      );
      if (!definitiveInvalidation) {
        // Transient outage (metadata 5xx, token 5xx, network, storage): keep
        // the saved account intact so the user can retry once reachable.
        if (expectedEpoch === sessionLifecycleEpoch && isStillOwner()) {
          publish({
            status: mobileErrorMessage(error, copy.signInFailedStatus),
          });
        }
        throw error;
      }
      await retireInvalidatedSession(
        error,
        expectedEpoch,
        next,
        keepActiveSessionOnFailure,
      );
      throw error;
    }
  }

  async function activateSession(
    next: MobileSession,
    message: string,
    expectedEpoch = sessionLifecycleEpoch,
    activationOptions: {
      readonly activateAccountId?: string;
      readonly expectedAttempt?: number;
      readonly deferBackgroundTasks?: boolean;
      readonly keepActiveSessionOnFailure?: boolean;
      readonly preservePendingConnect?: boolean;
      readonly invalidateConnectOnCommit?: boolean;
      readonly fromStartupDrain?: boolean;
      readonly expectedExternalConnectionEpoch?: number;
      readonly expectedSignInOperationEpoch?: number;
      readonly unlockAttemptEpoch?: number;
      readonly markUnlockedAccountId?: string;
    } = {},
  ): Promise<{
    readonly outcome: "activated" | "failed" | "superseded";
    readonly backgroundTasks?: Promise<void>;
  }> {
    const attempt =
      activationOptions.expectedAttempt ?? ++sessionActivationAttempt;
    if (
      expectedEpoch !== sessionLifecycleEpoch ||
      attempt !== sessionActivationAttempt
    ) {
      return { outcome: "superseded" };
    }
    const keepActiveOnFailure = Boolean(
      activationOptions.keepActiveSessionOnFailure,
    );
    const ownsActivation = () =>
      expectedEpoch === sessionLifecycleEpoch &&
      attempt === sessionActivationAttempt;

    let session: MobileSession;
    try {
      session = await freshenSession(
        next,
        expectedEpoch,
        false,
        keepActiveOnFailure,
        ownsActivation,
      );
    } catch {
      return { outcome: "failed" };
    }
    if (!ownsActivation()) {
      return { outcome: "superseded" };
    }

    // Persist the newly selected active account BEFORE retiring the previous
    // session lifecycle or stopping its push listeners, and retain the
    // returned list so activeAccountId and session are committed atomically.
    const activationStartOwner = startLifecycleEpoch;
    const previousVisibleActiveId = state.activeAccountId;
    let committedList: MobileAccountList | undefined;
    if (activationOptions.activateAccountId) {
      try {
        committedList = await enqueueSessionStorageOperation(async () => {
          if (!ownsActivation()) return undefined;
          return await setActiveMobileAccount({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            accountId: activationOptions.activateAccountId!,
          });
        });
      } catch (error) {
        if (ownsActivation()) {
          publish({
            status: mobileErrorMessage(error, copy.accountMissingStatus),
          });
        }
        return { outcome: "failed" };
      }
      if (!committedList || !ownsActivation()) {
        const canRollbackSupersededSwitch = () =>
          activationStartOwner === startLifecycleEpoch &&
          expectedEpoch === sessionLifecycleEpoch &&
          state.activeAccountId === previousVisibleActiveId;
        if (
          committedList &&
          previousVisibleActiveId &&
          previousVisibleActiveId !== activationOptions.activateAccountId &&
          canRollbackSupersededSwitch()
        ) {
          // Our storage write committed before another attempt superseded us;
          // reconcile persisted activeAccountId back to the visible active
          // account only within the same lifecycle/start epoch.
          await enqueueSessionStorageOperation(async () => {
            if (!canRollbackSupersededSwitch()) return;
            const persisted = await loadAccountList();
            if (!canRollbackSupersededSwitch()) return;
            if (
              persisted.activeId === activationOptions.activateAccountId &&
              persisted.accounts.some((row) => row.id === previousVisibleActiveId)
            ) {
              await setActiveMobileAccount({
                adapter: options.adapter,
                nativeBridge: options.nativeBridge,
                accountId: previousVisibleActiveId,
              });
            }
          }).catch(() => undefined);
        }
        return { outcome: "superseded" };
      }
    }

    const previousSession = state.session;
    const previousPushRegistration = state.pushRegistration;
    const previousPushGeneration = pushRegistrationGeneration;
    const replacedSession = Boolean(previousSession);
    const epoch = invalidateSessionLifecycle(
      activationOptions.unlockAttemptEpoch,
    );
    activeSessionCommitEpoch = epoch;
    const stillActiveCommit = () => epoch === sessionLifecycleEpoch;
    pendingActivatingAccountId = activationOptions.activateAccountId;
    try {
      await stopPushEventListeners();
      if (!stillActiveCommit()) return { outcome: "superseded" };

      if (replacedSession) {
        await enqueuePushOperation(async () => {
          if (previousSession && previousPushRegistration) {
            await unregisterPusherIfUnowned(
              previousSession,
              previousPushRegistration,
              previousPushGeneration,
            );
          }
          await flushOrphanedDeferredPushers();
        });
        if (!stillActiveCommit()) return { outcome: "superseded" };
      }
      const knownHosts = await rememberKnownHost(session);
      if (!stillActiveCommit()) return { outcome: "superseded" };

      // Revalidate against storage if this activation targets a saved account
      // so an inactive signOutAccount() that removed the row during cleanup
      // cannot be resurrected in memory; fall back to committedList on read error.
      let finalAccountList = committedList;
      if (activationOptions.activateAccountId) {
        const verified = await enqueueSessionStorageOperation(async () => {
          if (!stillActiveCommit()) return undefined;
          try {
            return await loadMobileAccounts({
              adapter: options.adapter,
              nativeBridge: options.nativeBridge,
            });
          } catch {
            return undefined;
          }
        });
        if (!stillActiveCommit()) return { outcome: "superseded" };
        if (verified) {
          if (
            !verified.accounts.some(
              (row) => row.id === activationOptions.activateAccountId,
            )
          ) {
            return { outcome: "superseded" };
          }
          finalAccountList = verified;
        }
      }
      const accountList = accountListState(
        finalAccountList ?? (await loadAccountList()),
      );
      if (!stillActiveCommit()) return { outcome: "superseded" };

      const preservePendingConnect = Boolean(
        activationOptions.preservePendingConnect,
      );
      const clearsRetry =
        !preservePendingConnect &&
        Boolean(
          state.connectionRetryHost &&
            sameHost(state.connectionRetryHost, session.hostUrl),
        );
      if (clearsRetry) {
        await clearPendingRetryHandoff();
        if (!stillActiveCommit()) return { outcome: "superseded" };
      }
      const shouldInvalidateConnect =
        Boolean(activationOptions.invalidateConnectOnCommit) &&
        !preservePendingConnect &&
        (activationOptions.expectedExternalConnectionEpoch === undefined ||
          activationOptions.expectedExternalConnectionEpoch ===
            externalConnectionEpoch) &&
        (activationOptions.expectedSignInOperationEpoch === undefined ||
          activationOptions.expectedSignInOperationEpoch ===
            signInOperationEpoch);
      if (shouldInvalidateConnect) {
        advanceConnectionEpoch(
          activationOptions.fromStartupDrain ? "startup-drain" : "external",
        );
        signInOperationEpoch += 1;
        connectionAbortController?.abort();
        connectionAbortController = undefined;
      }
      if (activeSessionCommitEpoch === epoch) {
        activeSessionCommitEpoch = undefined;
      }
      const hasNewerInFlightSignIn =
        activationOptions.expectedSignInOperationEpoch !== undefined &&
        activationOptions.expectedSignInOperationEpoch !==
          signInOperationEpoch &&
        activeSignInEpoch !== undefined &&
        activeSignInEpoch === signInOperationEpoch &&
        !shouldInvalidateConnect;
      if (activationOptions.markUnlockedAccountId) {
        unlockedAccountIds.add(activationOptions.markUnlockedAccountId);
      }
      publish({
        session,
        knownHosts,
        ...accountList,
        // When merely restoring/unlocking an existing session, preserve any
        // pending discovery, retry context, or same-host add-account intent.
        // When completing a new sign-in or explicit account switch, clear
        // same-host discovery/retry because that host is now active.
        ...(!preservePendingConnect &&
        state.discovery &&
        sameHost(state.discovery.hostUrl, session.hostUrl)
          ? {
              discovery: undefined,
              connectPayload: undefined,
              roundtripVerified: false,
            }
          : {}),
        ...(clearsRetry
          ? {
              connectionRetryHost: undefined,
              connectionError: undefined,
            }
          : {}),
        ...(preservePendingConnect || hasNewerInFlightSignIn
          ? {}
          : { addingAccount: false }),
        ...(hasNewerInFlightSignIn ? {} : { signInLoading: false }),
        lockedSession: undefined,
        unlockLoading: false,
        lastPushNotification: undefined,
        ...(replacedSession
          ? {
              home: undefined,
              homeStatus: "",
              homeLoading: false,
              pushRegistration: undefined,
              pushStatus: "",
            }
          : {}),
        status: message,
      });
    } finally {
      if (activeSessionCommitEpoch === epoch) {
        activeSessionCommitEpoch = undefined;
      }
      if (
        activationOptions.activateAccountId &&
        pendingActivatingAccountId === activationOptions.activateAccountId
      ) {
        pendingActivatingAccountId = undefined;
      }
    }
    const runBackgroundTasks = async () => {
      await refreshHomeForSession(session, epoch);
      if (!currentMatchingSession(session, epoch)) return;
      await controller.registerPushNotifications(session);
      if (!currentMatchingSession(session, epoch)) return;
      await startPushEventListeners(session, epoch);
      if (!currentMatchingSession(session, epoch)) return;
      await openPendingRoute(session);
    };
    const backgroundTasks = runBackgroundTasks();
    if (activationOptions.deferBackgroundTasks) {
      return { outcome: "activated", backgroundTasks };
    }
    await backgroundTasks;
    return { outcome: "activated" };
  }

  function invalidateSessionLifecycle(keepUnlockEpoch?: number): number {
    sessionLifecycleEpoch += 1;
    pushRegistrationGeneration += 1;
    releaseAllSharedPushOwnership();
    if (
      keepUnlockEpoch === undefined ||
      keepUnlockEpoch !== unlockOperationEpoch
    ) {
      unlockOperationEpoch += 1;
      activeUnlockEpoch = undefined;
    }
    return sessionLifecycleEpoch;
  }

  // The launch-payload listener keeps custody until its removal callback
  // actually returns: a throwing callback keeps its handle so a later
  // start or stop can finish the removal it could not confirm, instead of
  // dropping the handle and leaking the live registration.
  // A bridge may also declare the removal asynchronous (Tauri's listen()
  // resolves to async _unlisten: the JS handler detaches synchronously and
  // the native event|unlisten invoke follows): the returned promise settles
  // the confirmation, and a rejection keeps custody exactly like a throw.
  function retireLaunchPayloadListener(): void | Promise<void> {
    // A removal already in flight is the same custody: wait on it instead
    // of re-invoking the callback, so no adapter's detach can race a second
    // unlisten call.
    if (launchPayloadRemoval) return launchPayloadRemoval;
    const unlisten = launchPayloadUnlisten;
    if (!unlisten) return;
    const pending = unlisten();
    if (pending && typeof pending.then === "function") {
      launchPayloadRemoval = Promise.resolve(pending)
        .then(() => {
          // Clear only when the removal itself resolved, and only if no
          // newer registration already replaced this handle.
          if (launchPayloadUnlisten === unlisten) {
            launchPayloadUnlisten = undefined;
          }
        })
        .finally(() => {
          launchPayloadRemoval = undefined;
        });
      return launchPayloadRemoval;
    }
    launchPayloadUnlisten = undefined;
  }

  function enqueuePushOperation(operation: () => Promise<void>): Promise<void> {
    const queued = pushOperationQueue.then(operation, operation);
    pushOperationQueue = queued.catch(() => undefined);
    return queued;
  }

  function enqueueSessionStorageOperation<Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const queued = sessionStorageQueue.then(operation, operation);
    sessionStorageQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  /** Saves a new sign-in and makes it active, unless the lifecycle moved on. */
  async function commitSignedInSession(
    session: MobileSession,
    expectedEpoch: number,
    isStillValid: () => boolean = () => true,
  ): Promise<MobileAccountSummary | undefined> {
    const stillValid = () =>
      expectedEpoch === sessionLifecycleEpoch && isStillValid();
    const result = await enqueueSessionStorageOperation(async () => {
      if (!stillValid()) return undefined;
      const before = await loadAccountList();
      if (!stillValid()) return undefined;
      const saved = await saveMobileAccountSessionWithEviction({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
        session,
        activate: true,
        shouldCommit: stillValid,
      });
      if (!saved.row) return undefined;
      if (!stillValid()) {
        // The sign-in was cancelled while the final list write was in flight:
        // compensate by removing a newly created row and restoring activeId.
        const savedRow = saved.row;
        const wasNew = !before.accounts.some(
          (account) => account.id === savedRow.id,
        );
        if (wasNew) {
          await removeMobileAccountSession({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            accountId: savedRow.id,
          }).catch(() => undefined);
        }
        if (
          before.activeId &&
          before.activeId !== savedRow.id &&
          state.activeAccountId === before.activeId
        ) {
          await setActiveMobileAccount({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            accountId: before.activeId,
          }).catch(() => undefined);
        }
        return undefined;
      }
      return saved;
    });
    if (!result?.row) return undefined;
    unlockedAccountIds.add(result.row.id);
    if (result.evicted.length > 0) {
      notifyAccountScopesRetired(result.evicted, "evicted");
    }
    return result.row;
  }

  async function persistRefreshedSession(
    session: MobileSession,
    expectedRefreshToken?: string,
  ) {
    const saved = await enqueueSessionStorageOperation(async () =>
      await saveMobileAccountSession({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
        session,
        activate: false,
        onlyIfExisting: true,
        ...(expectedRefreshToken !== undefined
          ? { expectedRefreshToken }
          : {}),
      }),
    );
    // Signed out or replaced by a newer sign-in during the refresh: revoke the rotated tokens.
    if (!saved) await revokeSessionBestEffort(session);
  }

  async function loadAccountList(): Promise<MobileAccountList> {
    try {
      return await loadMobileAccounts({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
      });
    } catch {
      return { accounts: state.accounts, activeId: state.activeAccountId };
    }
  }

  /**
   * Notifies the product once per scope whose saved row a retirement path
   * actually removed. Detached on purpose: the row is already gone, so the
   * sign-out must not wait on product cleanup; a cleanup failure is surfaced
   * through the status stream rather than hidden or faked as a purge.
   */
  function notifyAccountScopesRetired(
    retired: readonly MobileAccountSummary[],
    reason: MobileRetiredScopeReason,
  ) {
    for (const row of retired) {
      unlockedAccountIds.delete(row.id);
    }
    const notify = options.onAccountScopeRetired;
    if (!notify) return;
    for (const row of retired) {
      const scope: MobileRetiredAccountScope = {
        id: row.id,
        hostUrl: row.hostUrl,
        product: row.product,
        ...(row.accountId ? { accountId: row.accountId } : {}),
        reason,
      };
      void Promise.resolve()
        .then(() => notify(scope))
        .catch((error) => {
          publish({
            status: mobileErrorMessage(
              error,
              copy.accountCleanupFailedStatus,
            ),
          });
        });
    }
  }

  async function revokeSessionBestEffort(session: MobileSession) {
    const customRevoke = options.customSignIn?.revokeSession;
    if (customRevoke) {
      let handled: boolean;
      try {
        handled = await customRevoke({ session, fetch: options.fetch });
      } catch {
        // Best effort, and never a reason to send the hook's credential to
        // the standard issuer or host revocation instead.
        handled = true;
      }
      if (handled) return;
    }
    await Promise.allSettled([
      revokeMobileHostSession({ session, fetch: options.fetch }),
      revokeMobileOidcSession({ session, fetch: options.fetch }),
    ]);
  }

  async function reapplyActivePushRegistration(
    targetSession: MobileSession,
    targetRegistration: MobilePushRegistration,
    expectedEpoch: number,
    readyStatus = copy.pushReadyStatus,
  ): Promise<
    | { readonly outcome: "committed" | "timed-out" | "stale"; readonly generation: number }
    | { readonly outcome: "failed"; readonly generation: number; readonly error: unknown }
  > {
    const active = currentMatchingSession(targetSession, expectedEpoch);
    if (!active || !options.registerPush) {
      return { outcome: "stale", generation: pushRegistrationGeneration };
    }
    const repairGen = ++pushRegistrationGeneration;
    const key = pushOwnershipKey(active, targetRegistration);
    beginPendingPusher(active, targetRegistration, repairGen, expectedEpoch);
    const clearStaleReadyIfOwned = (statusMessage: string) => {
      if (
        repairGen !== pushRegistrationGeneration ||
        !currentMatchingSession(targetSession, expectedEpoch)
      ) {
        return;
      }
      const entry = pusherOwnership.get(key);
      if (
        entry &&
        entry.committedEpoch === expectedEpoch &&
        entry.committedGen !== undefined &&
        entry.committedGen <= repairGen
      ) {
        entry.committedGen = undefined;
        entry.committedEpoch = undefined;
        prunePusherEntry(key);
      }
      releaseSharedPushOwnershipIfIdle(key);
      const clearsCurrentToken =
        state.pushRegistration &&
        pushOwnershipKey(active, state.pushRegistration) === key;
      publish({
        ...(clearsCurrentToken ? { pushRegistration: undefined } : {}),
        pushStatus: statusMessage,
      });
    };
    const repairPromise = Promise.resolve().then(() =>
      options.registerPush!({
        session: active,
        registration: targetRegistration,
      }),
    );
    const repairResult = await settleWithinResult(
      repairPromise,
      signOutCleanupTimeoutMs,
    );
    if (repairResult.status === "timed-out") {
      clearStaleReadyIfOwned(
        mobileErrorMessage(
          new Error("Host push registration timed out."),
          copy.pushFailedStatus,
        ),
      );
      void repairPromise.then(
        () => {
          void enqueuePushOperation(async () => {
            if (
              repairGen === pushRegistrationGeneration &&
              currentMatchingSession(targetSession, expectedEpoch)
            ) {
              if (
                consumePendingNeedsReapply(
                  active,
                  targetRegistration,
                  repairGen,
                )
              ) {
                clearPendingPusherAttempt(
                  active,
                  targetRegistration,
                  repairGen,
                );
                await reapplyActivePushRegistration(
                  active,
                  targetRegistration,
                  expectedEpoch,
                  readyStatus,
                );
                return;
              }
              commitPusherOwnership(
                active,
                targetRegistration,
                repairGen,
                expectedEpoch,
              );
              publish({
                pushRegistration: targetRegistration,
                pushStatus: readyStatus,
              });
              await flushOrphanedDeferredPushers();
              return;
            }
            await handleStalePusherSuccess(
              active,
              targetRegistration,
              repairGen,
            );
          });
        },
        (error) => {
          void enqueuePushOperation(async () => {
            await handleFailedPusherAttempt(
              active,
              targetRegistration,
              repairGen,
            );
            clearStaleReadyIfOwned(
              mobileErrorMessage(error, copy.pushFailedStatus),
            );
          });
        },
      );
      return { outcome: "timed-out", generation: repairGen };
    }
    if (repairResult.status === "rejected") {
      await handleFailedPusherAttempt(active, targetRegistration, repairGen);
      clearStaleReadyIfOwned(
        mobileErrorMessage(repairResult.reason, copy.pushFailedStatus),
      );
      return {
        outcome: "failed",
        generation: repairGen,
        error: repairResult.reason,
      };
    }
    if (
      repairGen !== pushRegistrationGeneration ||
      !currentMatchingSession(targetSession, expectedEpoch)
    ) {
      await handleStalePusherSuccess(active, targetRegistration, repairGen);
      return { outcome: "stale", generation: repairGen };
    }
    if (consumePendingNeedsReapply(active, targetRegistration, repairGen)) {
      clearPendingPusherAttempt(active, targetRegistration, repairGen);
      return await reapplyActivePushRegistration(
        active,
        targetRegistration,
        expectedEpoch,
        readyStatus,
      );
    }
    commitPusherOwnership(
      active,
      targetRegistration,
      repairGen,
      expectedEpoch,
    );
    publish({
      pushRegistration: targetRegistration,
      pushStatus: readyStatus,
    });
    await flushOrphanedDeferredPushers();
    return { outcome: "committed", generation: repairGen };
  }

  async function unregisterPushBestEffort(
    session: MobileSession,
    registration: MobilePushRegistration,
    deleteGen = pushRegistrationGeneration,
  ) {
    if (!options.unregisterPush) return;
    try {
      let unregSucceeded = false;
      const unregPromise = Promise.resolve()
        .then(async () => {
          await options.unregisterPush!({ session, registration });
          unregSucceeded = true;
        })
        .catch(() => undefined);
      const result = await settleWithinResult(
        unregPromise,
        signOutCleanupTimeoutMs,
      );
      if (result.status === "timed-out") {
        void unregPromise.then(() => {
          if (!unregSucceeded) return;
          const key = pushOwnershipKey(session, registration);
          notifyOtherSharedPushOwnersOfDelete(
            pushOwnerScope,
            key,
            controllerPushOwnerId,
          );
          void enqueuePushOperation(async () => {
            const entry = pusherOwnership.get(key);
            if (!entry || !options.registerPush) return;
            // If a newer registration for the active session is already in
            // flight, mark it to re-apply before reporting ready rather than
            // letting this late DELETE leave the host unregistered.
            if (markActivePendingPushersForReapply(entry, deleteGen)) {
              return;
            }
            if (
              entry.committedGen === undefined ||
              entry.committedGen <= deleteGen ||
              !isPusherActivelyCommitted(key, entry) ||
              !state.session ||
              !state.pushRegistration
            ) {
              return;
            }
            if (entry.committedGen !== pushRegistrationGeneration) {
              // A newer registration attempt (e.g. a rotated token) already
              // superseded this committed generation; drop the now-deleted
              // registration without stealing the global generation counter.
              entry.committedGen = undefined;
              entry.committedEpoch = undefined;
              prunePusherEntry(key);
              publish({ pushRegistration: undefined });
              return;
            }
            // A timed-out DELETE settled on the host after a newer registration
            // for the same pusher already committed; re-apply with full
            // generation tracking so late completion after sign-out cleans up.
            await reapplyActivePushRegistration(
              state.session,
              state.pushRegistration,
              sessionLifecycleEpoch,
            );
          });
        });
      }
    } catch {
      // A failed cleanup must not restore or roll back a newer lifecycle.
      // Provider rejection and host retention remain the final backstop.
    }
  }

  async function unregisterNativePushBestEffort() {
    try {
      await settleWithin(
        Promise.resolve()
          .then(() => options.nativeBridge.unregisterPushNotifications?.())
          .catch(() => undefined),
        signOutCleanupTimeoutMs,
      );
    } catch {
      // Provider cleanup is best effort. A later registration obtains the
      // current provider identity and host retention bounds stale rows.
    }
  }

  function enqueuePushListenerOperation<Result>(
    operation: () => Promise<Result>,
  ): Promise<Result> {
    const queued = pushListenerQueue.then(operation, operation);
    pushListenerQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    return queued;
  }

  async function stopPushEventListeners(): Promise<boolean> {
    return await enqueuePushListenerOperation(async () => {
      return await stopPushEventListenersLocked();
    });
  }

  async function stopPushEventListenersLocked(): Promise<boolean> {
    const unlisteners = pushEventUnlisteners;
    pushEventUnlisteners = [];
    const { retained, timedOut } =
      await stopRegisteredPushEventListeners(unlisteners);
    if (retained.length > 0) {
      pushEventUnlisteners = [...retained, ...pushEventUnlisteners];
      return false;
    }
    return !timedOut && unsettledPushUnlisteners.size === 0;
  }

  async function stopRegisteredPushEventListeners(
    unlisteners: Array<() => void | Promise<void>>,
  ): Promise<{
    readonly retained: Array<() => void | Promise<void>>;
    readonly timedOut: boolean;
  }> {
    const retained: Array<() => void | Promise<void>> = [];
    let timedOut = false;
    const tasks = unlisteners.map(async (unlisten) => {
      const attempt = Promise.resolve().then(() => unlisten());
      const result = await settleWithinResult(attempt, signOutCleanupTimeoutMs);
      if (result.status === "timed-out") {
        timedOut = true;
        const tracked = attempt
          .catch(() => {
            if (!pushEventUnlisteners.includes(unlisten)) {
              pushEventUnlisteners.push(unlisten);
            }
          })
          .finally(() => {
            unsettledPushUnlisteners.delete(tracked);
          });
        unsettledPushUnlisteners.add(tracked);
        return;
      }
      if (result.status === "rejected") {
        retained.push(unlisten);
      }
    });
    await Promise.all(tasks);
    return { retained, timedOut };
  }

  async function awaitBoundedPushRegistration(
    registration: Promise<() => void | Promise<void>>,
  ): Promise<() => void | Promise<void>> {
    const result = await settleWithinResult(
      registration,
      signOutCleanupTimeoutMs,
    );
    if (result.status === "fulfilled") return result.value;
    if (result.status === "rejected") throw result.reason;
    const tracked = registration
      .then(async (lateUnlisten) => {
        const stopResult = await stopRegisteredPushEventListeners([
          lateUnlisten,
        ]);
        if (stopResult.retained.length > 0) {
          pushEventUnlisteners = [
            ...pushEventUnlisteners,
            ...stopResult.retained,
          ];
        }
      })
      .catch(() => undefined)
      .finally(() => {
        unsettledPushUnlisteners.delete(tracked);
      });
    unsettledPushUnlisteners.add(tracked);
    throw new Error("Push listener registration timed out.");
  }

  async function startPushEventListeners(
    session: MobileSession,
    epoch = sessionLifecycleEpoch,
  ) {
    await enqueuePushListenerOperation(async () => {
      const cleaned = await stopPushEventListenersLocked();
      if (!cleaned) {
        if (currentMatchingSession(session, epoch)) {
          publish({ pushStatus: copy.pushEventsFailedStatus });
        }
        return;
      }
      if (!currentMatchingSession(session, epoch)) return;
      const nextUnlisteners: Array<() => void | Promise<void>> = [];
      const bridge = options.nativeBridge;
      try {
        if (bridge.onPushNotificationReceived) {
          nextUnlisteners.push(
            await awaitBoundedPushRegistration(
              bridge.onPushNotificationReceived((notification) => {
                void handlePushNotificationEvent(
                  session,
                  epoch,
                  "received",
                  notification,
                );
              }),
            ),
          );
          if (!currentMatchingSession(session, epoch)) {
            const { retained } =
              await stopRegisteredPushEventListeners(nextUnlisteners);
            if (retained.length > 0) {
              pushEventUnlisteners = [...pushEventUnlisteners, ...retained];
            }
            return;
          }
        }
        if (bridge.onPushNotificationTapped) {
          nextUnlisteners.push(
            await awaitBoundedPushRegistration(
              bridge.onPushNotificationTapped((notification) => {
                void handlePushNotificationEvent(
                  session,
                  epoch,
                  "tapped",
                  notification,
                );
              }),
            ),
          );
          if (!currentMatchingSession(session, epoch)) {
            const { retained } =
              await stopRegisteredPushEventListeners(nextUnlisteners);
            if (retained.length > 0) {
              pushEventUnlisteners = [...pushEventUnlisteners, ...retained];
            }
            return;
          }
        }
        if (bridge.onPushTokenRefresh && options.registerPush) {
          nextUnlisteners.push(
            await awaitBoundedPushRegistration(
              bridge.onPushTokenRefresh(
                {
                  hostUrl: session.hostUrl,
                  product: session.product,
                },
                (registration) => {
                  void handlePushTokenRefresh(session, epoch, registration);
                },
              ),
            ),
          );
          if (!currentMatchingSession(session, epoch)) {
            const { retained } =
              await stopRegisteredPushEventListeners(nextUnlisteners);
            if (retained.length > 0) {
              pushEventUnlisteners = [...pushEventUnlisteners, ...retained];
            }
            return;
          }
        }
        pushEventUnlisteners = nextUnlisteners;
      } catch (error) {
        const { retained } =
          await stopRegisteredPushEventListeners(nextUnlisteners);
        if (retained.length > 0) {
          pushEventUnlisteners = [...pushEventUnlisteners, ...retained];
        }
        if (currentMatchingSession(session, epoch)) {
          publish({
            pushStatus: mobileErrorMessage(error, copy.pushEventsFailedStatus),
          });
        }
      }
    });
  }

  function currentMatchingSession(
    session: MobileSession,
    epoch = sessionLifecycleEpoch,
  ) {
    if (
      epoch !== sessionLifecycleEpoch ||
      activeSessionCommitEpoch === sessionLifecycleEpoch
    ) {
      return undefined;
    }
    const current = state.session;
    if (
      !current ||
      current.hostUrl !== session.hostUrl ||
      current.product !== session.product ||
      current.accountId !== session.accountId
    ) {
      return undefined;
    }
    return current;
  }

  async function handlePushNotificationEvent(
    session: MobileSession,
    epoch: number,
    kind: MobilePushNotificationEventKind,
    notification: MobilePushNotification,
  ) {
    const current = currentMatchingSession(session, epoch);
    if (!current) return;
    publish({
      lastPushNotification: notification,
      pushStatus:
        kind === "tapped"
          ? copy.pushNotificationTappedStatus
          : copy.pushNotificationReceivedStatus,
    });
    try {
      await options.handlePushNotification?.({
        session: current,
        kind,
        notification,
      });
    } catch (error) {
      if (currentMatchingSession(session, epoch)) {
        publish({
          pushStatus: mobileErrorMessage(error, copy.pushEventsFailedStatus),
        });
      }
    }
  }

  async function handlePushTokenRefresh(
    session: MobileSession,
    epoch: number,
    registration: MobilePushRegistration,
  ) {
    await enqueuePushOperation(async () => {
      const current = currentMatchingSession(session, epoch);
      if (!current || !options.registerPush) return;
      const previousRegistration = state.pushRegistration;
      const regGen = ++pushRegistrationGeneration;
      let activeRegGen = regGen;
      const existingRefreshEntry = pusherOwnership.get(
        pushOwnershipKey(current, registration),
      );
      if (
        previousRegistration &&
        samePushRegistration(previousRegistration, registration) &&
        (!existingRefreshEntry ||
          existingRefreshEntry.pendingNeedsReapply.size === 0)
      ) {
        commitPusherOwnership(current, registration, regGen, epoch);
        publish({ pushStatus: copy.pushTokenRefreshedStatus });
        await flushOrphanedDeferredPushers();
        return;
      }
      publish({
        pushLoading: true,
        pushStatus: copy.pushRegisteringStatus,
      });
      beginPendingPusher(current, registration, regGen, epoch);
      let pendingRegistration: MobilePushRegistration | undefined = registration;
      let timedOutInFlight = false;
      try {
        const refreshRegPromise = options.registerPush({
          session: current,
          registration,
        });
        const refreshRegResult = await settleWithinResult(
          refreshRegPromise,
          signOutCleanupTimeoutMs,
        );
        if (refreshRegResult.status === "timed-out") {
          timedOutInFlight = true;
          void refreshRegPromise.then(
            () => {
              void enqueuePushOperation(async () => {
                if (
                  regGen === pushRegistrationGeneration &&
                  currentMatchingSession(session, epoch)
                ) {
                  const activePrevious = state.pushRegistration;
                  if (
                    activePrevious &&
                    pushOwnershipKey(current, activePrevious) !==
                      pushOwnershipKey(current, registration)
                  ) {
                    await unregisterPusherIfUnowned(
                      current,
                      activePrevious,
                      regGen,
                    );
                    if (
                      regGen !== pushRegistrationGeneration ||
                      !currentMatchingSession(session, epoch)
                    ) {
                      await handleStalePusherSuccess(
                        current,
                        registration,
                        regGen,
                      );
                      return;
                    }
                    if (state.pushRegistration === activePrevious) {
                      publish({ pushRegistration: undefined });
                    }
                  }
                  if (
                    consumePendingNeedsReapply(current, registration, regGen)
                  ) {
                    clearPendingPusherAttempt(current, registration, regGen);
                    await reapplyActivePushRegistration(
                      current,
                      registration,
                      epoch,
                      copy.pushTokenRefreshedStatus,
                    );
                    return;
                  }
                  commitPusherOwnership(current, registration, regGen, epoch);
                  publish({
                    pushRegistration: registration,
                    pushStatus: copy.pushTokenRefreshedStatus,
                  });
                  await flushOrphanedDeferredPushers();
                  return;
                }
                await handleStalePusherSuccess(current, registration, regGen);
              });
            },
            () => {
              void enqueuePushOperation(async () => {
                await handleFailedPusherAttempt(current, registration, regGen);
              });
            },
          );
          throw new Error("Push token refresh registration timed out.");
        }
        if (refreshRegResult.status === "rejected") {
          throw refreshRegResult.reason;
        }
        if (
          regGen !== pushRegistrationGeneration ||
          !currentMatchingSession(session, epoch)
        ) {
          await handleStalePusherSuccess(current, registration, regGen);
          return;
        }
        if (
          previousRegistration &&
          pushOwnershipKey(current, previousRegistration) !==
            pushOwnershipKey(current, registration)
        ) {
          await unregisterPusherIfUnowned(current, previousRegistration, regGen);
          if (
            regGen !== pushRegistrationGeneration ||
            !currentMatchingSession(session, epoch)
          ) {
            await handleStalePusherSuccess(current, registration, regGen);
            return;
          }
          if (state.pushRegistration === previousRegistration) {
            publish({ pushRegistration: undefined });
          }
        }
        if (consumePendingNeedsReapply(current, registration, regGen)) {
          clearPendingPusherAttempt(current, registration, regGen);
          pendingRegistration = undefined;
          const repaired = await reapplyActivePushRegistration(
            current,
            registration,
            epoch,
            copy.pushTokenRefreshedStatus,
          );
          activeRegGen = repaired.generation;
          if (repaired.outcome === "timed-out") {
            timedOutInFlight = true;
            throw new Error("Push token refresh registration timed out.");
          }
          if (repaired.outcome === "failed") {
            throw repaired.error;
          }
          await flushOrphanedDeferredPushers();
          return;
        }
        commitPusherOwnership(current, registration, regGen, epoch);
        publish({
          pushRegistration: registration,
          pushStatus: copy.pushTokenRefreshedStatus,
        });
        await flushOrphanedDeferredPushers();
      } catch (error) {
        if (pendingRegistration && !timedOutInFlight) {
          await handleFailedPusherAttempt(current, pendingRegistration, regGen);
        }
        if (
          activeRegGen === pushRegistrationGeneration &&
          currentMatchingSession(session, epoch)
        ) {
          publish({
            pushStatus: mobileErrorMessage(error, copy.pushFailedStatus),
          });
        }
      } finally {
        if (
          activeRegGen === pushRegistrationGeneration &&
          currentMatchingSession(session, epoch)
        ) {
          publish({ pushLoading: false });
        }
      }
    });
  }

  async function openPendingRoute(session: MobileSession) {
    const pendingRoute = state.pendingRoute;
    if (!pendingRoute) return;
    const effectiveHostUrl = pendingRoute.hostUrl ?? pendingRouteOriginHostUrl;
    if (
      effectiveHostUrl &&
      normalizeHostUrl(effectiveHostUrl) !== normalizeHostUrl(session.hostUrl)
    ) {
      return;
    }
    if (!routeMatchesSession(pendingRoute, session)) return;
    if (inFlightRoute?.route === pendingRoute) return;
    await openRoutePayload(pendingRoute, sessionLifecycleEpoch);
  }

  interface HomeRefreshCoordinator {
    readonly epoch: number;
    runningForced: boolean;
    pendingNormal: boolean;
    pendingForced: boolean;
    forcedTarget?: MobileSession;
    currentNormalWaiters: Array<() => void>;
    currentForcedWaiters: Array<() => void>;
    nextNormalWaiters: Array<() => void>;
    nextForcedWaiters: Array<() => void>;
    readonly done: Promise<void>;
  }
  let homeRefreshCoordinator: HomeRefreshCoordinator | undefined;

  async function refreshHomeForSession(
    current: MobileSession,
    epoch: number,
    forced = false,
  ) {
    if (!options.loadHome || !currentMatchingSession(current, epoch)) return;
    if (
      forced &&
      (state.session !== current || !current.refreshToken || !current.oidcIssuer)
    ) {
      return;
    }
    const loadHome = options.loadHome;
    const existing = homeRefreshCoordinator;
    if (existing && existing.epoch === epoch) {
      if (forced) {
        if (existing.runningForced) {
          return await new Promise<void>((resolve) => {
            existing.currentForcedWaiters.push(resolve);
          });
        }
        existing.pendingForced = true;
        existing.forcedTarget = current;
        return await new Promise<void>((resolve) => {
          existing.nextForcedWaiters.push(resolve);
        });
      }
      existing.pendingNormal = true;
      return await new Promise<void>((resolve) => {
        existing.nextNormalWaiters.push(resolve);
      });
    }

    const resolveAll = (waiters: Array<() => void>) => {
      for (const resolve of waiters.splice(0, waiters.length)) resolve();
    };

    let coordinator!: HomeRefreshCoordinator;
    const initialWaiter = new Promise<void>((resolve) => {
      coordinator = {
        epoch,
        runningForced: forced,
        pendingNormal: false,
        pendingForced: false,
        forcedTarget: forced ? current : undefined,
        currentNormalWaiters: forced ? [] : [resolve],
        currentForcedWaiters: forced ? [resolve] : [],
        nextNormalWaiters: [],
        nextForcedWaiters: [],
        done: Promise.resolve(),
      };
    });

    const drain = async () => {
      let passForced = forced;
      let passSession = state.session ?? current;
      try {
        while (currentMatchingSession(passSession, epoch)) {
          coordinator.runningForced = passForced;
          await loadHomeForSession(passSession, epoch, passForced, loadHome);
          resolveAll(coordinator.currentNormalWaiters);
          if (passForced) {
            resolveAll(coordinator.currentForcedWaiters);
          }
          if (!currentMatchingSession(passSession, epoch)) break;
          const active = state.session;
          if (!active) break;

          if (coordinator.pendingForced) {
            const target = coordinator.forcedTarget;
            coordinator.pendingForced = false;
            coordinator.forcedTarget = undefined;
            const stillNeedsForced =
              Boolean(target) &&
              state.session === target &&
              Boolean(target?.refreshToken) &&
              Boolean(target?.oidcIssuer);
            if (stillNeedsForced && target) {
              coordinator.pendingNormal = false;
              coordinator.currentNormalWaiters.push(
                ...coordinator.nextNormalWaiters.splice(0),
              );
              coordinator.currentForcedWaiters.push(
                ...coordinator.nextForcedWaiters.splice(0),
              );
              passForced = true;
              passSession = target;
              continue;
            }
            // The prior pass already rotated or replaced the rejected session.
            resolveAll(coordinator.nextForcedWaiters);
          }

          if (coordinator.pendingNormal) {
            coordinator.pendingNormal = false;
            coordinator.currentNormalWaiters.push(
              ...coordinator.nextNormalWaiters.splice(0),
            );
            passForced = false;
            passSession = active;
            continue;
          }
          break;
        }
      } finally {
        resolveAll(coordinator.currentNormalWaiters);
        resolveAll(coordinator.currentForcedWaiters);
        resolveAll(coordinator.nextNormalWaiters);
        resolveAll(coordinator.nextForcedWaiters);
        if (homeRefreshCoordinator === coordinator) {
          homeRefreshCoordinator = undefined;
        }
      }
    };

    homeRefreshCoordinator = coordinator;
    (coordinator as { done: Promise<void> }).done = drain();
    await initialWaiter;
  }

  async function loadHomeForSession(
    current: MobileSession,
    epoch: number,
    forced: boolean,
    loadHome: NonNullable<CreateMobileClientControllerOptions<Home>["loadHome"]>,
  ) {
    publish({ homeLoading: true, homeStatus: copy.homeLoadingStatus });
    try {
      const session = await freshenSession(
        current,
        epoch,
        forced,
        false,
        () => Boolean(currentMatchingSession(current, epoch)),
      );
      if (!currentMatchingSession(current, epoch)) return;
      if (session !== current) publish({ session });
      const home = await loadHome(session);
      if (!currentMatchingSession(session, epoch)) return;
      publish({
        home,
        homeStatus: copy.homeReadyStatus,
      });
    } catch (error) {
      if (currentMatchingSession(current, epoch)) {
        publish({
          home: undefined,
          homeStatus: mobileErrorMessage(error, copy.homeFailedStatus),
        });
      }
    } finally {
      if (currentMatchingSession(current, epoch)) {
        publish({ homeLoading: false });
      }
    }
  }

  async function openRoutePayload(
    route: MobileRoutePayload,
    originatingSessionEpoch = sessionLifecycleEpoch,
    fromStartupDrain = false,
  ) {
    const routeEpoch = ++routeOperationEpoch;
    const current = state.session;
    if (
      current &&
      originatingSessionEpoch === sessionLifecycleEpoch &&
      routeMatchesSession(route, current)
    ) {
      inFlightRoute = { route, routeEpoch };
      if (state.pendingRoute === route) {
        publish({ pendingRoute: undefined });
      }
      try {
        await openMobileHostRoute(options.openHostRoute, current, route.path);
        if (
          routeEpoch !== routeOperationEpoch ||
          originatingSessionEpoch !== sessionLifecycleEpoch
        ) {
          return;
        }
        pendingRouteOriginHostUrl = undefined;
        publish({
          pendingRoute: undefined,
          status: copy.routeOpenedStatus,
        });
      } catch (error) {
        if (
          routeEpoch !== routeOperationEpoch ||
          originatingSessionEpoch !== sessionLifecycleEpoch
        ) {
          return;
        }
        // Remember the originating host privately so a later sign-in to a
        // different host never opens a route that failed on this host, while
        // preserving the public MobileRoutePayload shape.
        pendingRouteOriginHostUrl = route.hostUrl ?? current.hostUrl;
        publish({
          pendingRoute: route,
          status: mobileErrorMessage(error, copy.routeFailedStatus),
        });
      } finally {
        if (inFlightRoute?.routeEpoch === routeEpoch) {
          inFlightRoute = undefined;
        }
      }
      return;
    }

    if (route.hostUrl) {
      // A saved session for that host is reused; the route opens once the
      // switch activates it.
      const routeHost = normalizeHostUrl(route.hostUrl);
      const saved = state.accounts.find(
        (account) =>
          account.hostUrl === routeHost && account.id !== state.activeAccountId,
      );
      // A product shell that opts in never switches accounts on a link alone:
      // the host is shown as discovered instead, so the user chooses to switch
      // or sign in, and the route opens once that account is active.
      if (saved && current && !options.adapter.confirmRouteAccountSwitch) {
        const routeExternalEpoch = externalConnectionEpoch;
        publish({ pendingRoute: route, status: copy.routePendingStatus });
        await switchAccountInternal(saved.id, {
          fromStartupDrain,
          expectedExternalConnectionEpoch: routeExternalEpoch,
        });
        return;
      }
      publish({
        pendingRoute: route,
        connectInput: route.hostUrl,
        status: copy.routePendingStatus,
      });
      const outcome = await connectToInput(
        route.hostUrl,
        true,
        {},
        false,
        fromStartupDrain,
      );
      if (routeEpoch !== routeOperationEpoch) return;
      if (outcome === "failed") {
        // The host could not be reached, so there is nothing to confirm or
        // dismiss. Drop the screen rather than open it later, when that host
        // is chosen for another reason. The connect error stays the status.
        if (state.pendingRoute === route) publish({ pendingRoute: undefined });
        return;
      }
      if (outcome === "superseded") {
        // Another connect, an account switch, "add account" or stop cut the
        // lookup short. Unless that host is on screen to confirm, drop the
        // screen for the same reason as above.
        if (
          state.pendingRoute === route &&
          !(state.discovery && sameHost(state.discovery.hostUrl, routeHost))
        ) {
          publish({ pendingRoute: undefined });
        }
        return;
      }
      publish({ status: copy.routePendingStatus });
      return;
    }

    pendingRouteOriginHostUrl = route.hostUrl;
    publish({
      pendingRoute: route,
      status: copy.routeNeedsSessionStatus,
    });
  }

  function routeMatchesSession(
    route: MobileRoutePayload,
    session: MobileSession,
  ): boolean {
    if (!route.hostUrl) return true;
    return (
      normalizeHostUrl(route.hostUrl) === normalizeHostUrl(session.hostUrl)
    );
  }

  async function loadKnownHosts() {
    try {
      return await loadMobileKnownHosts({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
      });
    } catch {
      return [];
    }
  }

  async function rememberKnownHost(
    host: HostDiscovery | MobileSession | MobileKnownHost,
  ) {
    try {
      return await rememberMobileKnownHost({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
        host,
      });
    } catch {
      return state.knownHosts;
    }
  }

  async function removeKnownHost(hostUrl: string): Promise<{
    readonly ok: boolean;
    readonly hosts: readonly MobileKnownHost[];
    readonly error?: unknown;
  }> {
    try {
      const hosts = await removeMobileKnownHost({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
        hostUrl,
      });
      return { ok: true, hosts };
    } catch (error) {
      return { ok: false, hosts: state.knownHosts, error };
    }
  }

  async function clearKnownHostList(): Promise<{
    readonly ok: boolean;
    readonly hosts: readonly MobileKnownHost[];
    readonly error?: unknown;
  }> {
    try {
      const hosts = await clearMobileKnownHosts({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
      });
      return { ok: true, hosts };
    } catch (error) {
      return { ok: false, hosts: state.knownHosts, error };
    }
  }

  /**
   * Discovers a host from a URL or connect payload. The host is remembered
   * in the recent list only after a sign-in to it succeeds (activateSession),
   * not when a link merely names it.
   */
  async function connectToInput(
    input: string,
    preservePendingRoute = false,
    parseOptions: {
      readonly expectedScheme?: string;
      readonly strictCallback?: boolean;
      readonly allowedCallbackOrigins?: readonly string[];
      readonly allowLoopbackHost?: boolean;
      readonly explicitRetry?: boolean;
    } = {},
    updateConnectInputFromHost = false,
    fromStartupDrain = false,
  ): Promise<"discovered" | "already-connected" | "failed" | "superseded"> {
    const connectEpoch = advanceConnectionEpoch(
      fromStartupDrain ? "startup-drain" : "external",
    );
    signInOperationEpoch += 1;
    if (!preservePendingRoute) {
      routeOperationEpoch += 1;
    }
    connectionAbortController?.abort();
    const abortController = new AbortController();
    connectionAbortController = abortController;
    const previousRetryHandoff = parseOptions.explicitRetry
      ? pendingRetryHandoff
      : undefined;
    if (!parseOptions.explicitRetry) {
      void clearPendingRetryHandoff();
    }
    publish({
      status: copy.checkingStatus,
      connectPayload: undefined,
      roundtripVerified: false,
      discovery: undefined,
      connectionRetryHost: undefined,
      connectionError: undefined,
      signInLoading: false,
      ...(preservePendingRoute ? {} : { pendingRoute: undefined }),
    });
    let retryHost: string | undefined;
    let retryHandoffNonce: string | undefined;
    let retrySetupTicket: string | undefined;
    let retryProduct: MobileProductKind | undefined;
    let retryRunId: string | undefined;
    let retryCapsuleId: string | undefined;
    let retryExpiresAt: number | undefined;
    let retryAddingAccount = state.addingAccount;
    try {
      const payload = parseConnectInputForController(
        input,
        options.adapter,
        parseOptions,
      );
      const matchingRetry =
        parseOptions.explicitRetry &&
        previousRetryHandoff &&
        previousRetryHandoff.hostUrl === payload.hostUrl &&
        now() <= previousRetryHandoff.expiresAt
          ? previousRetryHandoff
          : undefined;
      const effectivePayload: MobileConnectPayload = matchingRetry
        ? {
            hostUrl: matchingRetry.hostUrl,
            product: matchingRetry.product,
            setupTicket: matchingRetry.setupTicket,
            ...(matchingRetry.handoffNonce
              ? { handoffNonce: matchingRetry.handoffNonce }
              : {}),
            ...(matchingRetry.runId ? { runId: matchingRetry.runId } : {}),
            ...(matchingRetry.capsuleId
              ? { capsuleId: matchingRetry.capsuleId }
              : {}),
          }
        : payload;
      const acceptedProducts = options.adapter.acceptAnyConnectProduct
        ? undefined
        : new Set(
            options.adapter.acceptedConnectProducts ?? [
              options.adapter.product,
            ],
          );
      if (
        effectivePayload.product &&
        acceptedProducts &&
        !acceptedProducts.has(effectivePayload.product)
      ) {
        throw new Error("Mobile connect payload product mismatch.");
      }
      if (updateConnectInputFromHost) {
        publish({ connectInput: effectivePayload.hostUrl });
      }

      // Restore persisted account-addition intent when a verified cold return
      // targets the same host for a second account.
      const peekedHandoff = effectivePayload.handoffNonce
        ? await peekMatchingHandoffRecord(effectivePayload.handoffNonce)
        : undefined;
      if (connectEpoch !== connectionEpoch) return "superseded";
      const effectiveAddingAccount =
        state.addingAccount ||
        Boolean(matchingRetry?.addingAccount) ||
        Boolean(peekedHandoff?.addingAccount);
      retryAddingAccount = effectiveAddingAccount;

      const connected = state.session ?? state.lockedSession;
      if (
        connected &&
        !effectiveAddingAccount &&
        normalizeHostUrl(connected.hostUrl) === effectivePayload.hostUrl
      ) {
        if (effectivePayload.handoffNonce) {
          await consumeMatchingHandoffNonce(
            effectivePayload.handoffNonce,
            connectEpoch,
          );
        }
        await clearPendingRetryHandoff();
        // A connect link for the host already in use just opens the app: there
        // is nothing to sign in to or switch, so no "another host" prompt.
        publish({
          status: copy.alreadyConnectedStatus,
          roundtripVerified: false,
          connectionError: undefined,
        });
        return "already-connected";
      }
      if (!preservePendingRoute) {
        retryHost = effectivePayload.hostUrl;
        retryHandoffNonce = effectivePayload.handoffNonce;
        retrySetupTicket = effectivePayload.setupTicket;
        retryProduct = effectivePayload.product;
        retryRunId = effectivePayload.runId;
        retryCapsuleId = effectivePayload.capsuleId;
        retryExpiresAt = matchingRetry?.expiresAt;
      }
      const discovery = await discoverHost({
        hostUrl: effectivePayload.hostUrl,
        expectedProduct:
          options.adapter.strictDiscoveryProduct === false
            ? undefined
            : (options.adapter.discoveryProduct ?? options.adapter.product),
        fetch: options.fetch,
        signal: abortController.signal,
      });
      if (connectEpoch !== connectionEpoch) return "superseded";
      requireHostCapabilities(
        discovery,
        options.adapter.requiredHostCapabilities,
      );
      const consumed = await consumeMatchingHandoffNonce(
        effectivePayload.handoffNonce,
        connectEpoch,
      );
      const roundtripVerified = consumed.verified;
      if (connectEpoch !== connectionEpoch) return "superseded";
      await clearPendingRetryHandoff();
      if (connectEpoch !== connectionEpoch) return "superseded";
      publish({
        connectPayload: effectivePayload,
        roundtripVerified,
        discovery,
        ...(effectiveAddingAccount ? { addingAccount: true } : {}),
        connectionError: undefined,
        status: effectivePayload.setupTicket
          ? `${copy.discoveredStatus} Unverified setup reference received.`
          : roundtripVerified
            ? copy.roundtripVerifiedStatus
            : copy.discoveredStatus,
      });
      return "discovered";
    } catch (error) {
      if (
        connectEpoch !== connectionEpoch ||
        isMobileAbortError(error) ||
        abortController.signal.aborted
      ) {
        return "superseded";
      }
      const canRetry = Boolean(retryHost) && isRetryableMobileError(error);
      if (canRetry && retryHost) {
        await savePendingRetryHandoff(
          {
            hostUrl: retryHost,
            ...(retryHandoffNonce ? { handoffNonce: retryHandoffNonce } : {}),
            ...(retrySetupTicket ? { setupTicket: retrySetupTicket } : {}),
            ...(retryProduct ? { product: retryProduct } : {}),
            ...(retryRunId ? { runId: retryRunId } : {}),
            ...(retryCapsuleId ? { capsuleId: retryCapsuleId } : {}),
            ...(retryAddingAccount ? { addingAccount: true } : {}),
            ...(retryExpiresAt !== undefined ? { expiresAt: retryExpiresAt } : {}),
          },
          connectEpoch,
        );
      } else {
        await clearPendingRetryHandoff();
      }
      if (connectEpoch !== connectionEpoch) return "superseded";
      const errorMessage = mobileErrorMessage(error, "Host connection failed.");
      publish({
        connectPayload: undefined,
        connectionRetryHost: canRetry ? retryHost : undefined,
        connectionError: errorMessage,
        status: errorMessage,
      });
      return "failed";
    } finally {
      if (connectionAbortController === abortController) {
        connectionAbortController = undefined;
      }
    }
  }

  async function lockRemainingAccountAfterSignOut(
    initialList: MobileAccountList,
    wasLocked: boolean,
    expectedEpoch: number,
    startOwner: number,
  ): Promise<"locked" | "activate" | "empty" | "superseded" | "failed"> {
    const owns = () =>
      startOwner === startLifecycleEpoch &&
      expectedEpoch === sessionLifecycleEpoch;
    let currentList = initialList;

    while (currentList.accounts.length > 0) {
      if (!owns()) return "superseded";
      const candidate = currentList.accounts[0]!;
      if (
        !wasLocked &&
        sessionUnlockMode(options) !== "required" &&
        unlockedAccountIds.has(candidate.id)
      ) {
        return "activate";
      }
      let target: MobileSession | undefined;
      try {
        const loaded = await readMobileAccountSessionWithRetirement({
          adapter: options.adapter,
          nativeBridge: options.nativeBridge,
          accountId: candidate.id,
        });
        if (loaded.retired) {
          notifyAccountScopesRetired([loaded.retired], "session-invalidated");
        }
        if (loaded.failure) throw loaded.failure.error;
        target = loaded.session;
      } catch (error) {
        if (!owns()) return "superseded";
        const refreshed = await loadAccountList();
        if (!owns()) return "superseded";
        if (refreshed.accounts.some((row) => row.id === candidate.id)) {
          publish({
            ...accountListState(refreshed),
            session: undefined,
            lockedSession: undefined,
            status: mobileErrorMessage(error, copy.accountMissingStatus),
          });
          return "failed";
        }
        currentList = refreshed;
        continue;
      }
      if (!owns()) return "superseded";
      if (!target) {
        const refreshed = await loadAccountList();
        if (!owns()) return "superseded";
        if (refreshed.accounts.some((row) => row.id === candidate.id)) {
          publish({
            ...accountListState(refreshed),
            session: undefined,
            lockedSession: undefined,
            status: copy.accountMissingStatus,
          });
          return "failed";
        }
        currentList = refreshed;
        continue;
      }
      const mustLock =
        wasLocked || (await shouldLockRestoredSession(options, target));
      if (!owns()) return "superseded";
      if (!mustLock) {
        return "activate";
      }
      let nextList: MobileAccountList | undefined;
      try {
        nextList = await enqueueSessionStorageOperation(async () => {
          if (!owns()) return undefined;
          return await setActiveMobileAccount({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            accountId: candidate.id,
          });
        });
      } catch (error) {
        if (!owns()) return "superseded";
        const refreshed = await loadAccountList();
        if (!owns()) return "superseded";
        publish({
          ...accountListState(refreshed),
          session: undefined,
          lockedSession: undefined,
          status: mobileErrorMessage(error, copy.accountMissingStatus),
        });
        return "failed";
      }
      if (!nextList || !owns()) return "superseded";
      invalidateSessionLifecycle();
      publish({
        ...accountListState(nextList),
        session: undefined,
        lockedSession: target,
        home: undefined,
        homeStatus: "",
        homeLoading: false,
        status: copy.sessionLockedStatus,
      });
      return "locked";
    }
    return "empty";
  }

  async function lockFirstRemainingSavedAccountOnStart(
    initialAccounts: readonly MobileAccountSummary[],
    startEpoch: number,
    startActivationAttempt: number,
    ownsStart: () => boolean,
  ): Promise<void> {
    const stillOwned = () =>
      ownsStart() &&
      startEpoch === sessionLifecycleEpoch &&
      startActivationAttempt === sessionActivationAttempt;
    const candidates = [...initialAccounts];
    let retiredAny = false;
    while (candidates.length > 0 && stillOwned()) {
      const candidate = candidates.shift()!;
      let target: MobileSession | undefined;
      try {
        const loaded = await readMobileAccountSessionWithRetirement({
          adapter: options.adapter,
          nativeBridge: options.nativeBridge,
          accountId: candidate.id,
        });
        if (loaded.retired) {
          retiredAny = true;
          notifyAccountScopesRetired([loaded.retired], "session-invalidated");
        }
        if (loaded.failure) continue;
        target = loaded.session;
      } catch {
        // Transient storage read error: keep the account list intact;
        // switchAccountInternal still enforces shouldLockRestoredSession.
        return;
      }
      if (!stillOwned()) return;
      if (!target) continue;
      const shouldLock = await shouldLockRestoredSession(options, target);
      if (!stillOwned()) return;
      if (!shouldLock) {
        if (retiredAny) {
          const refreshed = await loadAccountList();
          if (stillOwned()) publish(accountListState(refreshed));
        }
        return;
      }
      let nextList: MobileAccountList | undefined;
      try {
        nextList = await enqueueSessionStorageOperation(async () => {
          if (!stillOwned()) return undefined;
          return await setActiveMobileAccount({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            accountId: candidate.id,
          });
        });
      } catch {
        if (stillOwned() && retiredAny) {
          const refreshed = await loadAccountList();
          if (stillOwned()) publish(accountListState(refreshed));
        }
        return;
      }
      if (!nextList || !stillOwned()) return;
      publish({
        ...accountListState(nextList),
        session: undefined,
        lockedSession: target,
        home: undefined,
        homeStatus: "",
        homeLoading: false,
        pushRegistration: undefined,
        lastPushNotification: undefined,
        pushStatus: "",
        pushLoading: false,
        status: copy.sessionLockedStatus,
      });
      return;
    }
    if (retiredAny && stillOwned()) {
      const refreshed = await loadAccountList();
      if (stillOwned()) publish(accountListState(refreshed));
    }
  }

  async function signOutAccountInternal(
    accountId: string | undefined,
    currentSession: MobileSession | undefined,
  ) {
    const wasLocked = Boolean(state.lockedSession && !state.session);
    const previousLockedSession = wasLocked ? state.lockedSession : undefined;
    const previousActiveAccountId = state.activeAccountId;
    const currentPushRegistration = state.pushRegistration;
    const pushGenBeforeSignOut = pushRegistrationGeneration;
    const startOwner = startLifecycleEpoch;
    void clearPendingRetryHandoff();
    handoffLaunchGeneration += 1;
    const cancelledHandoffNonce = pendingHandoffNonce?.nonce;
    const cancelHandoffSequence = globalHandoffSaveSequence;
    rememberConsumedHandoffNonce(cancelledHandoffNonce);
    pendingHandoffNonce = undefined;
    const handoffNonceCleanup = clearPendingHandoffNonce(
      cancelledHandoffNonce,
      cancelHandoffSequence,
    );
    signOutGeneration += 1;
    advanceConnectionEpoch();
    signInOperationEpoch += 1;
    routeOperationEpoch += 1;
    launchDispatchGeneration += 1;
    connectionAbortController?.abort();
    connectionAbortController = undefined;
    const signOutEpoch = invalidateSessionLifecycle();
    const ownsSignOut = () =>
      startOwner === startLifecycleEpoch &&
      signOutEpoch === sessionLifecycleEpoch;
    publish({
      connectPayload: undefined,
      roundtripVerified: false,
      discovery: undefined,
      connectionRetryHost: undefined,
      connectionError: undefined,
      pendingRoute: undefined,
      session: undefined,
      // Keep the lock screen active while removing a locked account so
      // remaining saved accounts never flash unlocked during storage or
      // network sign-out cleanup.
      ...(wasLocked ? {} : { lockedSession: undefined }),
      signInLoading: false,
      unlockLoading: false,
      addingAccount: false,
      home: undefined,
      homeStatus: "",
      homeLoading: false,
      pushRegistration: undefined,
      lastPushNotification: undefined,
      pushStatus: "",
      pushLoading: false,
      status: "",
    });

    const listenerCleanup = stopPushEventListeners();
    const revocation = currentSession
      ? revokeSessionBestEffort(currentSession)
      : Promise.resolve();
    const pushCleanup = enqueuePushOperation(async () => {
      await Promise.allSettled([
        currentSession && currentPushRegistration
          ? unregisterPusherIfUnowned(
              currentSession,
              currentPushRegistration,
              pushGenBeforeSignOut,
            )
          : Promise.resolve(),
        flushOrphanedDeferredPushers(),
        unregisterNativePushBestEffort(),
      ]);
    });
    let list: MobileAccountList;
    let retired: MobileAccountSummary[];
    try {
      const outcome = await enqueueSessionStorageOperation(async () => {
        const before = await loadAccountList();
        await deleteCredentialFromStores(
          options.nativeBridge,
          mobileAuthRequestStorageKey(options.adapter),
        );
        let nextList: MobileAccountList;
        if (accountId) {
          nextList = await removeMobileAccountSession({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            accountId,
          });
        } else if (currentSession) {
          nextList = await removeMobileAccountSessionFor({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            session: currentSession,
          });
        } else {
          nextList = before;
        }
        return { list: nextList, retired: removedAccountRows(before, nextList) };
      });
      list = outcome.list;
      retired = outcome.retired;
    } catch (error) {
      const currentList = await loadAccountList();
      if (ownsSignOut()) {
        if (wasLocked) {
          const stillPresent = Boolean(
            previousLockedSession &&
              (previousActiveAccountId
                ? currentList.accounts.some(
                    (row) => row.id === previousActiveAccountId,
                  )
                : currentList.accounts.length > 0),
          );
          if (stillPresent) {
            publish({
              ...accountListState(currentList),
              lockedSession: previousLockedSession,
              status: mobileErrorMessage(error, copy.signOutFailedStatus),
            });
          } else if (currentList.accounts.length > 0) {
            await lockRemainingAccountAfterSignOut(
              currentList,
              true,
              signOutEpoch,
              startOwner,
            );
          } else {
            publish({
              ...accountListState(currentList),
              lockedSession: undefined,
              status: mobileErrorMessage(error, copy.signOutFailedStatus),
            });
          }
        } else {
          publish({
            ...accountListState(currentList),
            status: mobileErrorMessage(error, copy.signOutFailedStatus),
          });
        }
      }
      await settleWithin(
        Promise.allSettled([
          listenerCleanup,
          pushCleanup,
          revocation,
          handoffNonceCleanup,
        ]),
        signOutCleanupTimeoutMs,
      );
      throw error;
    }
    const cleanup = settleWithin(
      Promise.allSettled([
        listenerCleanup,
        pushCleanup,
        revocation,
        handoffNonceCleanup,
      ]),
      signOutCleanupTimeoutMs,
    );
    if (!ownsSignOut()) {
      notifyAccountScopesRetired(retired, "signed-out");
      await cleanup;
      return;
    }
    if (list.accounts.length === 0) {
      publish({
        ...accountListState(list),
        session: undefined,
        lockedSession: undefined,
        status: copy.signedOutStatus,
      });
      notifyAccountScopesRetired(retired, "signed-out");
      await cleanup;
      return;
    }
    if (wasLocked || sessionUnlockMode(options) !== "off") {
      notifyAccountScopesRetired(retired, "signed-out");
      const lockOutcome = await lockRemainingAccountAfterSignOut(
        list,
        wasLocked,
        signOutEpoch,
        startOwner,
      );
      if (
        lockOutcome === "locked" ||
        lockOutcome === "superseded" ||
        lockOutcome === "failed"
      ) {
        await cleanup;
        return;
      }
      if (lockOutcome === "empty") {
        if (ownsSignOut()) {
          const refreshed = await loadAccountList();
          if (ownsSignOut()) {
            publish({
              ...accountListState(refreshed),
              session: undefined,
              lockedSession: undefined,
              status: copy.signedOutStatus,
            });
          }
        }
        await cleanup;
        return;
      }
      if (ownsSignOut()) {
        const refreshed = await loadAccountList();
        if (ownsSignOut()) {
          publish({
            ...accountListState(refreshed),
            session: undefined,
            lockedSession: undefined,
            status: copy.signedOutStatus,
          });
        }
      }
      await cleanup;
      if (
        !ownsSignOut() ||
        state.session ||
        state.lockedSession ||
        state.addingAccount
      ) {
        return;
      }
      const next = (await loadAccountList()).accounts[0];
      if (
        next &&
        ownsSignOut() &&
        !state.session &&
        !state.lockedSession &&
        !state.addingAccount
      ) {
        await controller.switchAccount(next.id);
      }
      return;
    }
    publish({ ...accountListState(list), status: copy.signedOutStatus });
    notifyAccountScopesRetired(retired, "signed-out");
    await cleanup;
    // Continue with the most recently used remaining account only when this
    // controller still owns the lifecycle (stop() has not been called).
    if (!ownsSignOut()) {
      return;
    }
    const next = list.accounts[0];
    if (next && !state.session && !state.lockedSession && !state.addingAccount) {
      await controller.switchAccount(next.id);
    }
  }

  async function switchAccountInternal(
    accountId: string,
    switchOptions: {
      readonly fromStartupDrain?: boolean;
      readonly expectedExternalConnectionEpoch?: number;
    } = {},
  ) {
    const switchAttempt = ++sessionActivationAttempt;
    const switchStartOwner = startLifecycleEpoch;
    const switchExpectedExternalConnectionEpoch =
      switchOptions.expectedExternalConnectionEpoch ?? externalConnectionEpoch;
    const switchExpectedSignInEpoch = signInOperationEpoch;
    if (
      accountId === state.activeAccountId &&
      activeSessionCommitEpoch !== sessionLifecycleEpoch &&
      (pendingActivatingAccountId === undefined ||
        pendingActivatingAccountId === accountId) &&
      (state.session || state.lockedSession)
    ) {
      advanceConnectionEpoch(
        switchOptions.fromStartupDrain ? "startup-drain" : "external",
      );
      signInOperationEpoch += 1;
      connectionAbortController?.abort();
      connectionAbortController = undefined;
      publish({
        addingAccount: false,
        discovery: undefined,
        connectPayload: undefined,
        roundtripVerified: false,
        signInLoading: false,
      });
      // Reconcile persisted activeAccountId in case an earlier superseded
      // switch had already queued or completed a storage write for another row.
      await enqueueSessionStorageOperation(async () => {
        if (
          switchAttempt !== sessionActivationAttempt ||
          state.activeAccountId !== accountId
        ) {
          return;
        }
        const persisted = await loadAccountList();
        if (
          persisted.activeId !== accountId &&
          persisted.accounts.some((row) => row.id === accountId)
        ) {
          const restored = await setActiveMobileAccount({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            accountId,
          });
          if (
            switchAttempt === sessionActivationAttempt &&
            state.activeAccountId === accountId
          ) {
            publish(accountListState(restored));
          }
        }
      }).catch(() => undefined);
      return;
    }
    const switchEpoch = sessionLifecycleEpoch;
    const ownsSwitch = () =>
      switchEpoch === sessionLifecycleEpoch &&
      switchAttempt === sessionActivationAttempt;
    let target: MobileSession | undefined;
    try {
      const loaded = await readMobileAccountSessionWithRetirement({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
        accountId,
      });
      if (loaded.retired) notifyAccountScopesRetired([loaded.retired], "session-invalidated");
      if (loaded.failure) throw loaded.failure.error;
      target = loaded.session;
    } catch (error) {
      if (ownsSwitch()) {
        publish({
          ...accountListState(await loadAccountList()),
          status: mobileErrorMessage(error, copy.accountMissingStatus),
        });
      }
      return;
    }
    if (!ownsSwitch()) return;
    if (!target) {
      publish({
        ...accountListState(await loadAccountList()),
        status: copy.accountMissingStatus,
      });
      return;
    }
    // Keep pre-existing persisted accounts locked until explicitly unlocked or
    // freshly signed into in this controller lifecycle, and keep the app-wide
    // lock in place whenever a locked session is active.
    const lockedApp = Boolean(state.lockedSession && !state.session);
    const mustLock =
      lockedApp ||
      (!unlockedAccountIds.has(accountId) &&
        (await shouldLockRestoredSession(options, target)));
    if (!ownsSwitch()) return;
    if (mustLock || (state.lockedSession && !state.session)) {
      const previousVisibleActiveId = state.activeAccountId;
      let list: MobileAccountList | undefined;
      try {
        list = await enqueueSessionStorageOperation(async () => {
          if (!ownsSwitch()) return undefined;
          return await setActiveMobileAccount({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            accountId,
          });
        });
      } catch (error) {
        if (ownsSwitch()) {
          const visibleActiveId = state.activeAccountId;
          if (visibleActiveId) {
            await enqueueSessionStorageOperation(async () => {
              if (!ownsSwitch() || state.activeAccountId !== visibleActiveId) {
                return;
              }
              const persisted = await loadAccountList();
              if (
                persisted.activeId !== visibleActiveId &&
                persisted.accounts.some((row) => row.id === visibleActiveId)
              ) {
                await setActiveMobileAccount({
                  adapter: options.adapter,
                  nativeBridge: options.nativeBridge,
                  accountId: visibleActiveId,
                });
              }
            }).catch(() => undefined);
          }
          const currentList = await loadAccountList();
          publish({
            accounts: currentList.accounts,
            activeAccountId: visibleActiveId,
            status: mobileErrorMessage(error, copy.accountMissingStatus),
          });
        }
        return;
      }
      if (!list || !ownsSwitch()) {
        const canRollbackSupersededSwitch = () =>
          switchStartOwner === startLifecycleEpoch &&
          switchEpoch === sessionLifecycleEpoch &&
          state.activeAccountId === previousVisibleActiveId;
        if (
          list &&
          previousVisibleActiveId &&
          previousVisibleActiveId !== accountId &&
          canRollbackSupersededSwitch()
        ) {
          await enqueueSessionStorageOperation(async () => {
            if (!canRollbackSupersededSwitch()) return;
            const persisted = await loadAccountList();
            if (!canRollbackSupersededSwitch()) return;
            if (
              persisted.activeId === accountId &&
              persisted.accounts.some(
                (row) => row.id === previousVisibleActiveId,
              )
            ) {
              await setActiveMobileAccount({
                adapter: options.adapter,
                nativeBridge: options.nativeBridge,
                accountId: previousVisibleActiveId,
              });
            }
          }).catch(() => undefined);
        }
        return;
      }
      const previousSession = state.session;
      const previousPushRegistration = state.pushRegistration;
      const previousPushGeneration = pushRegistrationGeneration;
      invalidateSessionLifecycle();
      advanceConnectionEpoch(
        switchOptions.fromStartupDrain ? "startup-drain" : "external",
      );
      signInOperationEpoch += 1;
      connectionAbortController?.abort();
      connectionAbortController = undefined;
      publish({
        ...accountListState(list),
        session: undefined,
        addingAccount: false,
        discovery: undefined,
        connectPayload: undefined,
        connectionRetryHost: undefined,
        connectionError: undefined,
        roundtripVerified: false,
        signInLoading: false,
        unlockLoading: false,
        home: undefined,
        homeStatus: "",
        homeLoading: false,
        pushRegistration: undefined,
        lastPushNotification: undefined,
        pushStatus: "",
        pushLoading: false,
        lockedSession: target,
        status: copy.sessionLockedStatus,
      });
      if (previousSession) {
        const listenerCleanup = stopPushEventListeners();
        const pushCleanup = enqueuePushOperation(async () => {
          if (previousPushRegistration) {
            await unregisterPusherIfUnowned(
              previousSession,
              previousPushRegistration,
              previousPushGeneration,
            );
          }
          await flushOrphanedDeferredPushers();
        });
        await settleWithin(
          Promise.allSettled([listenerCleanup, pushCleanup]),
          signOutCleanupTimeoutMs,
        );
      }
      return;
    }
    // Prepare and refresh the target before committing activeAccountId or
    // clearing the current session/home, so a transient refresh failure
    // leaves the active account coherent.
    const hadActiveSession = Boolean(state.session);
    await activateSession(
      target,
      copy.accountSwitchedStatus,
      switchEpoch,
      {
        activateAccountId: accountId,
        expectedAttempt: switchAttempt,
        keepActiveSessionOnFailure: hadActiveSession,
        invalidateConnectOnCommit: true,
        fromStartupDrain: switchOptions.fromStartupDrain,
        expectedExternalConnectionEpoch: switchExpectedExternalConnectionEpoch,
        expectedSignInOperationEpoch: switchExpectedSignInEpoch,
        markUnlockedAccountId: accountId,
      },
    );
  }

  async function handleLaunchPayloadInternal(
    payload: string,
    fromStartupDrain: boolean,
  ) {
    if (!fromStartupDrain) {
      externalConnectionEpoch += 1;
    }
    const dispatchGeneration = ++launchDispatchGeneration;
    const originatingSessionEpoch = sessionLifecycleEpoch;
    if (
      isOidcCallbackPayloadForAdapter(payload, options.adapter) ||
      (isOidcCallbackPayload(payload) &&
        (await matchesPendingMobileAuthRedirect({
          adapter: options.adapter,
          nativeBridge: options.nativeBridge,
          callbackUrl: payload,
        })))
    ) {
      if (dispatchGeneration !== launchDispatchGeneration) return;
      await controller.completeSignIn(payload);
      return;
    }
    if (dispatchGeneration !== launchDispatchGeneration) return;
    if (
      isTakosumiConnectCallbackUrl(payload, {
        mobileScheme: options.adapter.mobileScheme,
        allowedCallbackOrigins: allowedConnectCallbackOrigins,
      })
    ) {
      await connectToInput(
        payload,
        false,
        {
          expectedScheme: options.adapter.mobileScheme,
          strictCallback: true,
          allowedCallbackOrigins: allowedConnectCallbackOrigins,
          allowLoopbackHost: options.allowLoopbackConnectCallback,
        },
        true,
        fromStartupDrain,
      );
      return;
    }
    try {
      const route = parseMobileRouteInput(payload, options.adapter);
      if (route) {
        await openRoutePayload(
          route,
          originatingSessionEpoch,
          fromStartupDrain,
        );
        return;
      }
    } catch (error) {
      if (dispatchGeneration === launchDispatchGeneration) {
        publish({
          status: mobileErrorMessage(error, copy.routeFailedStatus),
        });
      }
      return;
    }
    await connectToInput(
      payload,
      false,
      {
        expectedScheme: options.adapter.mobileScheme,
        allowedCallbackOrigins: allowedConnectCallbackOrigins,
        allowLoopbackHost: options.allowLoopbackConnectCallback,
      },
      true,
      fromStartupDrain,
    );
  }

  const controller: MobileClientController<Home> = {
    actions,
    getState() {
      return { ...state };
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(controller.getState());
      return () => {
        listeners.delete(listener);
      };
    },
    setConnectInput(input) {
      void clearPendingRetryHandoff();
      advanceConnectionEpoch();
      signInOperationEpoch += 1;
      connectionAbortController?.abort();
      connectionAbortController = undefined;
      publish({
        connectInput: input,
        connectionRetryHost: undefined,
        connectionError: undefined,
        signInLoading: false,
      });
    },
    setHostCenterOriginOverride(origin) {
      publish({ hostCenterOriginOverride: origin });
    },
    async start() {
      if (started) return;
      started = true;
      const startOwner = ++startLifecycleEpoch;
      const ownsStart = () => started && startOwner === startLifecycleEpoch;
      let acceptingPayloads = true;
      let bufferingStartupPayloads = true;
      let startupSettling = true;
      const startSignOutGeneration = signOutGeneration;
      const startExternalConnectionEpoch = externalConnectionEpoch;
      const startActivationAttempt = sessionActivationAttempt;
      const bufferedStartupPayloads: Array<{
        readonly payload: string;
        readonly signOutGeneration: number;
        readonly connectionEpoch: number;
      }> = [];
      let activeDrainingEntry:
        | {
            readonly payload: string;
            readonly signOutGeneration: number;
            readonly connectionEpoch: number;
          }
        | undefined;
      const seenBufferedKeys = new Set<string>();
      const dedupedStartupPayloads = new Map<string, number>();
      const startEpoch = sessionLifecycleEpoch;
      if (state.unlockLoading) {
        publish({ unlockLoading: false });
      }
      const isBufferedEntryCurrent = (entry: {
        readonly signOutGeneration: number;
        readonly connectionEpoch: number;
      }) =>
        entry.signOutGeneration === signOutGeneration &&
        entry.connectionEpoch === externalConnectionEpoch;
      try {
        // An unconfirmed cleanup still owns its listener: finish or refuse
        // it before registering another, so a retry never holds two live
        // registrations.
        const registration = launchPayloadRegistration.then(async () => {
          if (!ownsStart()) return;
          await retireLaunchPayloadListener();
          if (!ownsStart()) return;
          if (options.nativeBridge.onLaunchPayload) {
            launchPayloadUnlisten = await options.nativeBridge.onLaunchPayload(
              (payload) => {
                if (!ownsStart() || !acceptingPayloads) return;
                if (bufferingStartupPayloads) {
                  const dedupeKey = `${signOutGeneration}:${externalConnectionEpoch}:${payload}`;
                  if (!seenBufferedKeys.has(dedupeKey)) {
                    seenBufferedKeys.add(dedupeKey);
                    bufferedStartupPayloads.push({
                      payload,
                      signOutGeneration,
                      connectionEpoch: externalConnectionEpoch,
                    });
                  }
                  return;
                }
                // While startup background tasks (e.g. loadHome) are still
                // settling, drop identical duplicate deliveries of any startup
                // payload that was kept for the current sign-out generation,
                // while allowing distinct live payloads through immediately.
                const matchesActiveDraining =
                  activeDrainingEntry !== undefined &&
                  activeDrainingEntry.payload === payload &&
                  activeDrainingEntry.signOutGeneration === signOutGeneration &&
                  isBufferedEntryCurrent(activeDrainingEntry);
                if (
                  startupSettling &&
                  (dedupedStartupPayloads.get(payload) === signOutGeneration ||
                    matchesActiveDraining ||
                    bufferedStartupPayloads.some(
                      (queued) =>
                        queued.payload === payload &&
                        queued.signOutGeneration === signOutGeneration &&
                        isBufferedEntryCurrent(queued),
                    ))
                ) {
                  return;
                }
                void controller.handleLaunchPayload(payload);
              },
            );
            if (!ownsStart()) await retireLaunchPayloadListener();
          }
        });
        // The owning start still observes the rejection. A later attempt
        // gets its own chance to finish any retained cleanup, not that error.
        launchPayloadRegistration = registration.catch(() => {});
        await registration;
        if (!ownsStart()) return;

        const knownHosts = await loadKnownHosts();
        if (!ownsStart()) return;
        publish({ knownHosts });

        const restored = await readMobileAccountSessionWithRetirement({
          adapter: options.adapter,
          nativeBridge: options.nativeBridge,
        });
        if (restored.retired) notifyAccountScopesRetired([restored.retired], "session-invalidated");
        if (restored.failure) throw restored.failure.error;
        const existingSession = restored.session;
        if (!ownsStart()) return;
        const accountList = accountListState(await loadAccountList());
        if (!ownsStart()) return;
        publish(accountList);

        let backgroundTasks: Promise<void> | undefined;
        let pendingRestoration:
          | Promise<{
              readonly outcome: "activated" | "failed" | "superseded";
              readonly backgroundTasks?: Promise<void>;
            }>
          | undefined;
        if (
          startEpoch === sessionLifecycleEpoch &&
          startActivationAttempt === sessionActivationAttempt
        ) {
          if (existingSession) {
            const shouldLock = await shouldLockRestoredSession(
              options,
              existingSession,
            );
            if (!ownsStart()) return;
            if (
              startEpoch === sessionLifecycleEpoch &&
              startActivationAttempt === sessionActivationAttempt
            ) {
              if (shouldLock) {
                publish({
                  session: undefined,
                  home: undefined,
                  homeStatus: "",
                  homeLoading: false,
                  pushRegistration: undefined,
                  lastPushNotification: undefined,
                  pushStatus: "",
                  pushLoading: false,
                  lockedSession: existingSession,
                  status: copy.sessionLockedStatus,
                });
              } else if (mobileSessionNeedsRefresh(existingSession)) {
                // Do not block reading cold-launch connect/OIDC callbacks behind
                // a slow or failing network refresh of an older saved session.
                pendingRestoration = activateSession(
                  existingSession,
                  copy.sessionRestoredStatus,
                  startEpoch,
                  {
                    deferBackgroundTasks: true,
                    preservePendingConnect: true,
                    markUnlockedAccountId: accountList.activeAccountId,
                  },
                );
              } else {
                const activation = await activateSession(
                  existingSession,
                  copy.sessionRestoredStatus,
                  startEpoch,
                  {
                    deferBackgroundTasks: true,
                    preservePendingConnect: true,
                    markUnlockedAccountId: accountList.activeAccountId,
                  },
                );
                backgroundTasks = activation.backgroundTasks;
              }
            }
          } else if (
            accountList.accounts.length > 0 &&
            sessionUnlockMode(options) !== "off"
          ) {
            await lockFirstRemainingSavedAccountOnStart(
              accountList.accounts,
              startEpoch,
              startActivationAttempt,
              ownsStart,
            );
          }
        }

        if (!ownsStart()) return;
        // A retry that made it here recovered: drop the failure status so
        // the settled screen stops showing the startup failure text.
        if (state.status === copy.startupFailedStatus) {
          publish({ status: copy.initialStatus });
        }
        // Always read the initial launch payload even when a saved session's
        // refresh is pending/failing or home loading is still in flight.
        const initialPayload = await options.nativeBridge.getLaunchPayload();
        if (!ownsStart()) return;
        if (initialPayload) {
          const initialKey = `${startSignOutGeneration}:${startExternalConnectionEpoch}:${initialPayload}`;
          if (!seenBufferedKeys.has(initialKey)) {
            seenBufferedKeys.add(initialKey);
            bufferedStartupPayloads.unshift({
              payload: initialPayload,
              signOutGeneration: startSignOutGeneration,
              connectionEpoch: startExternalConnectionEpoch,
            });
          }
        }
        // Stop buffering as soon as the initial launch payload is collected so
        // live deep links arriving during async discovery dispatch immediately.
        bufferingStartupPayloads = false;
        const awaitPendingRestoration = async () => {
          if (!pendingRestoration) return;
          const restoration = pendingRestoration;
          pendingRestoration = undefined;
          const activation = await restoration;
          if (activation.backgroundTasks) {
            backgroundTasks = activation.backgroundTasks;
          }
        };
        let processedAnyStartupPayload = false;
        while (bufferedStartupPayloads.length > 0) {
          if (!ownsStart()) return;
          const entry = bufferedStartupPayloads.shift()!;
          if (!isBufferedEntryCurrent(entry)) {
            continue;
          }
          activeDrainingEntry = entry;
          try {
            const item = entry.payload;
            const isOidcCallback =
              isOidcCallbackPayloadForAdapter(item, options.adapter) ||
              (isOidcCallbackPayload(item) &&
                (await matchesPendingMobileAuthRedirect({
                  adapter: options.adapter,
                  nativeBridge: options.nativeBridge,
                  callbackUrl: item,
                })));
            if (!ownsStart()) return;
            if (!isBufferedEntryCurrent(entry)) {
              continue;
            }
            const isImmediateCallback =
              isOidcCallback ||
              isTakosumiConnectCallbackUrl(item, {
                mobileScheme: options.adapter.mobileScheme,
                allowedCallbackOrigins: allowedConnectCallbackOrigins,
              });
            if (isOidcCallback && pendingRestoration) {
              // An explicit cold-launch OIDC callback takes precedence over a
              // background refresh of an older saved session.
              sessionActivationAttempt += 1;
              pendingRestoration = undefined;
            }
            if (!isImmediateCallback && pendingRestoration) {
              await awaitPendingRestoration();
              if (!ownsStart()) return;
              if (!isBufferedEntryCurrent(entry)) {
                continue;
              }
            }
            dedupedStartupPayloads.set(item, entry.signOutGeneration);
            activeDrainingEntry = undefined;
            processedAnyStartupPayload = true;
            await handleLaunchPayloadInternal(item, true);
          } finally {
            if (activeDrainingEntry === entry) {
              activeDrainingEntry = undefined;
            }
          }
        }
        if (
          ownsStart() &&
          !processedAnyStartupPayload &&
          signOutGeneration === startSignOutGeneration &&
          externalConnectionEpoch === startExternalConnectionEpoch &&
          !state.discovery &&
          !pendingRetryHandoff
        ) {
          const restoredRetry = await restorePendingRetryHandoff();
          if (
            ownsStart() &&
            restoredRetry &&
            signOutGeneration === startSignOutGeneration &&
            externalConnectionEpoch === startExternalConnectionEpoch
          ) {
            publish({
              connectInput: restoredRetry.hostUrl,
              connectionRetryHost: restoredRetry.hostUrl,
              connectionError: copy.checkingStatus
                ? "Host connection failed."
                : undefined,
              ...(restoredRetry.addingAccount ? { addingAccount: true } : {}),
            });
          }
        }
        await awaitPendingRestoration();
        if (!ownsStart()) return;
        if (backgroundTasks) {
          await backgroundTasks;
        }
      } catch (error) {
        acceptingPayloads = false;
        // Restoring a saved session changes the session epoch itself; it
        // does not transfer ownership of this start or its failure cleanup.
        if (ownsStart()) {
          publish({ status: copy.startupFailedStatus });
          let cleanupError: unknown;
          try {
            await retireLaunchPayloadListener();
          } catch (failure) {
            cleanupError = failure;
          }
          // stop/restart may have happened while removal was settling.
          if (ownsStart()) started = false;
          if (cleanupError !== undefined) {
            // Both causes survive: the start error stays the cause of the
            // thrown aggregate instead of being replaced by the cleanup
            // failure that followed it.
            throw new AggregateError(
              [error, cleanupError],
              mobileErrorMessage(error, copy.startupFailedStatus),
              { cause: error },
            );
          }
        }
        throw error;
      } finally {
        activeDrainingEntry = undefined;
        bufferingStartupPayloads = false;
        startupSettling = false;
      }
    },
    stop() {
      startLifecycleEpoch += 1;
      handoffLaunchGeneration += 1;
      retryStorageGeneration += 1;
      pendingRetryHandoff = undefined;
      advanceConnectionEpoch();
      signInOperationEpoch += 1;
      routeOperationEpoch += 1;
      launchDispatchGeneration += 1;
      activeSignInEpoch = undefined;
      connectionAbortController?.abort();
      connectionAbortController = undefined;
      unlockedAccountIds.clear();
      invalidateSessionLifecycle();
      void enqueuePushOperation(() => flushOrphanedDeferredPushers());
      if (state.unlockLoading || state.signInLoading) {
        publish({ unlockLoading: false, signInLoading: false });
      }
      // Custody is kept on a removal the callback would not confirm: the
      // failure propagates rather than reporting a stop that leaves a live
      // listener behind.
      try {
        const pending = retireLaunchPayloadListener();
        if (pending) {
          // stop() cannot wait: a still-pending removal keeps its custody
          // and surfaces any refusal as a diagnostic, never a swallowed
          // rejection. The retained handle lets a later start/stop finish it.
          void pending.catch((error: unknown) => {
            console.error(
              "mobile client launch-payload listener removal failed",
              error,
            );
          });
        }
      } finally {
        void stopPushEventListeners();
        started = false;
      }
    },
    async handleLaunchPayload(payload) {
      await handleLaunchPayloadInternal(payload, false);
    },
    async connect() {
      const trimmed = state.connectInput.trim();
      const isRetry = Boolean(
        pendingRetryHandoff &&
          trimmed &&
          sameHost(pendingRetryHandoff.hostUrl, trimmed),
      );
      await connectToInput(state.connectInput, false, {
        explicitRetry: isRetry,
      });
    },
    async connectWithInput(input) {
      await connectToInput(input);
    },
    async connectKnownHost(hostUrl) {
      const isRetry = Boolean(
        pendingRetryHandoff && sameHost(pendingRetryHandoff.hostUrl, hostUrl),
      );
      if (isRetry) {
        advanceConnectionEpoch();
        signInOperationEpoch += 1;
        connectionAbortController?.abort();
        connectionAbortController = undefined;
        publish({
          connectInput: hostUrl,
          connectionRetryHost: undefined,
          connectionError: undefined,
          signInLoading: false,
        });
        await connectToInput(hostUrl, false, { explicitRetry: true });
        return;
      }
      controller.setConnectInput(hostUrl);
      await connectToInput(hostUrl);
    },
    async forgetKnownHost(hostUrl) {
      const result = await removeKnownHost(hostUrl);
      publish({
        knownHosts: result.hosts,
        status: result.ok
          ? copy.knownHostRemovedStatus
          : mobileErrorMessage(result.error, copy.knownHostsUpdateFailedStatus),
      });
    },
    async clearKnownHosts() {
      const result = await clearKnownHostList();
      publish({
        knownHosts: result.hosts,
        status: result.ok
          ? copy.knownHostsClearedStatus
          : mobileErrorMessage(result.error, copy.knownHostsUpdateFailedStatus),
      });
    },
    async openHostCenter(input) {
      const originOverride =
        input?.hostCenterOrigin !== undefined
          ? input.hostCenterOrigin
          : state.hostCenterOriginOverride;
      const handoffNonce = createHandoffNonce();
      const handoffSequence = registerPersistedHandoffNonceSequence(handoffNonce);
      const href = createHostCenterHref({
        adapter: options.adapter,
        returnUri: createMobileReturnUri(options.adapter),
        handoffNonce,
        hostCenterOriginOverride: originOverride,
      });
      const hostCenterOrigin = new URL(href).origin;
      const generation = ++handoffLaunchGeneration;
      const saved = await savePendingHandoffNonce({
        nonce: handoffNonce,
        hostCenterOrigin,
        addingAccount: state.addingAccount,
        generation,
        sequence: handoffSequence,
      });
      if (!saved || generation !== handoffLaunchGeneration) return;
      const openSystem =
        options.nativeBridge.openSystemUrl ??
        options.nativeBridge.openExternalUrl;
      try {
        await openSystem(href);
      } catch (error) {
        await clearPendingHandoffNonce(handoffNonce, handoffSequence);
        throw error;
      }
    },
    async startSignIn() {
      const current = state.discovery;
      if (!current) {
        publish({ status: copy.connectFirstStatus });
        return { focusInput: true };
      }
      if (
        activeSignInEpoch !== undefined &&
        activeSignInEpoch === signInOperationEpoch
      ) {
        return {};
      }
      const mySignInEpoch = ++signInOperationEpoch;
      activeSignInEpoch = mySignInEpoch;
      publish({ signInLoading: true, status: copy.preparingSignInStatus });
      try {
        const custom = options.customSignIn?.handles(current)
          ? options.customSignIn
          : undefined;
        const isCurrentSignIn = () =>
          mySignInEpoch === signInOperationEpoch && state.discovery === current;
        let authorizationUrl: string;
        let pendingOidcState: string | undefined;
        if (custom) {
          const customResult = await custom.begin({
            discovery: current,
            nativeBridge: options.nativeBridge,
            fetch: options.fetch,
          });
          authorizationUrl = customResult.authorizationUrl;
        } else {
          const oidcResult = await beginMobileOidcSignIn({
            adapter: options.adapter,
            discovery: current,
            nativeBridge: options.nativeBridge,
            scope: normalizeOidcScopes(
              options.oidcScopes ?? options.adapter.oidcScopes,
            ),
            shouldPersist: isCurrentSignIn,
            fetch: options.fetch,
          });
          authorizationUrl = oidcResult.authorizationUrl;
          pendingOidcState = oidcResult.request.state;
        }
        if (!isCurrentSignIn()) {
          if (pendingOidcState) {
            await clearMobileAuthRequestIfStateMatches(
              options.adapter,
              options.nativeBridge,
              pendingOidcState,
            ).catch(() => undefined);
          }
          return {};
        }
        publish({ status: copy.openingSignInStatus });
        await options.nativeBridge.openExternalUrl(authorizationUrl);
      } catch (error) {
        if (mySignInEpoch === signInOperationEpoch) {
          publish({
            status: mobileErrorMessage(error, copy.signInFailedStatus),
          });
        }
      } finally {
        if (activeSignInEpoch === mySignInEpoch) {
          activeSignInEpoch = undefined;
        }
        if (mySignInEpoch === signInOperationEpoch) {
          publish({ signInLoading: false });
        }
      }
      return {};
    },
    async signInWithPassword(password) {
      const current = state.discovery;
      if (!current) {
        publish({ status: copy.connectFirstStatus });
        return;
      }
      if (
        activeSignInEpoch !== undefined &&
        activeSignInEpoch === signInOperationEpoch
      ) {
        return;
      }
      // Explicit password sign-in supersedes any pending background session
      // restoration so a delayed refresh cannot invalidate its completion epoch.
      sessionActivationAttempt += 1;
      const mySignInEpoch = ++signInOperationEpoch;
      activeSignInEpoch = mySignInEpoch;
      const completionEpoch = sessionLifecycleEpoch;
      const isCurrentPasswordSignIn = () =>
        mySignInEpoch === signInOperationEpoch &&
        completionEpoch === sessionLifecycleEpoch &&
        state.discovery === current;
      publish({ signInLoading: true, status: copy.preparingSignInStatus });
      try {
        const session = await signInWithMobilePassword({
          adapter: options.adapter,
          discovery: current,
          nativeBridge: options.nativeBridge,
          password,
          persistSession: false,
          fetch: options.fetch,
        });
        if (!isCurrentPasswordSignIn()) {
          void revokeSessionBestEffort(session);
          return;
        }
        const committedRow = await commitSignedInSession(
          session,
          completionEpoch,
          isCurrentPasswordSignIn,
        );
        if (!committedRow) {
          void revokeSessionBestEffort(session);
          return;
        }
        if (!isCurrentPasswordSignIn()) {
          return;
        }
        await activateSession(session, copy.signedInStatus, completionEpoch, {
          markUnlockedAccountId: committedRow.id,
        });
      } catch (error) {
        if (
          mySignInEpoch === signInOperationEpoch &&
          completionEpoch === sessionLifecycleEpoch
        ) {
          publish({
            status: mobileErrorMessage(error, copy.signInFailedStatus),
          });
        }
      } finally {
        if (activeSignInEpoch === mySignInEpoch) {
          activeSignInEpoch = undefined;
        }
        if (
          mySignInEpoch === signInOperationEpoch &&
          completionEpoch === sessionLifecycleEpoch
        ) {
          publish({ signInLoading: false });
        }
      }
    },
    async completeSignIn(callbackUrl) {
      // Explicit sign-in completion supersedes any pending background session
      // restoration and binds to its own sign-in epoch so cancellation or host
      // changes invalidate a delayed token exchange.
      sessionActivationAttempt += 1;
      const mySignInEpoch = ++signInOperationEpoch;
      const completionEpoch = sessionLifecycleEpoch;
      const isStillValid = () =>
        mySignInEpoch === signInOperationEpoch &&
        completionEpoch === sessionLifecycleEpoch;
      publish({ status: copy.completingSignInStatus });
      try {
        const custom = options.customSignIn
          ? await options.customSignIn.complete({
              callbackUrl,
              nativeBridge: options.nativeBridge,
              fetch: options.fetch,
            })
          : undefined;
        if (custom && custom.product !== options.adapter.product) {
          throw new Error("Mobile session product does not match this app.");
        }
        const session =
          custom ??
          (await completeMobileOidcSignIn({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            callbackUrl,
            persistSession: false,
            fetch: options.fetch,
          }));
        if (!isStillValid()) {
          void revokeSessionBestEffort(session);
          return;
        }
        const committedRow = await commitSignedInSession(
          session,
          completionEpoch,
          isStillValid,
        );
        if (!committedRow) {
          void revokeSessionBestEffort(session);
          return;
        }
        if (!isStillValid()) return;
        await activateSession(session, copy.signedInStatus, completionEpoch, {
          markUnlockedAccountId: committedRow.id,
        });
      } catch (error) {
        if (isStillValid()) {
          publish({
            status: mobileErrorMessage(error, copy.signInFailedStatus),
          });
        }
      }
    },
    async unlockSession() {
      const current = state.lockedSession;
      if (!current) return;
      if (
        activeUnlockEpoch !== undefined &&
        activeUnlockEpoch === unlockOperationEpoch
      ) {
        return;
      }
      const myUnlockEpoch = ++unlockOperationEpoch;
      activeUnlockEpoch = myUnlockEpoch;
      const myActivationAttempt = ++sessionActivationAttempt;
      const unlockEpoch = sessionLifecycleEpoch;
      const unlockAccountId = state.activeAccountId;
      const ownsUnlock = () =>
        myUnlockEpoch === unlockOperationEpoch &&
        myActivationAttempt === sessionActivationAttempt &&
        unlockEpoch === sessionLifecycleEpoch &&
        state.lockedSession === current &&
        state.activeAccountId === unlockAccountId;
      publish({ unlockLoading: true });
      try {
        const unlocker = options.nativeBridge.authenticateBiometric;
        const biometricAvailable =
          options.nativeBridge.capabilities.biometricAuth &&
          Boolean(unlocker) &&
          (options.nativeBridge.checkBiometricAvailable
            ? await options.nativeBridge
                .checkBiometricAvailable()
                .catch(() => false)
            : true);
        if (!ownsUnlock()) return;
        if (!biometricAvailable || !unlocker) {
          if (sessionUnlockMode(options) === "required") {
            publish({ status: copy.sessionUnlockUnavailableStatus });
            return;
          }
          await activateSession(
            current,
            copy.sessionRestoredStatus,
            unlockEpoch,
            {
              activateAccountId: unlockAccountId,
              expectedAttempt: myActivationAttempt,
              preservePendingConnect: true,
              unlockAttemptEpoch: myUnlockEpoch,
              markUnlockedAccountId: unlockAccountId,
            },
          );
          return;
        }
        publish({ status: copy.sessionUnlockingStatus });
        const authenticated = await unlocker(
          resolveSessionUnlockPrompt(options.sessionUnlock, current),
        );
        if (!ownsUnlock()) return;
        if (!authenticated) {
          publish({ status: copy.sessionUnlockFailedStatus });
          return;
        }
        await activateSession(current, copy.sessionUnlockedStatus, unlockEpoch, {
          activateAccountId: unlockAccountId,
          expectedAttempt: myActivationAttempt,
          preservePendingConnect: true,
          unlockAttemptEpoch: myUnlockEpoch,
          markUnlockedAccountId: unlockAccountId,
        });
      } catch (error) {
        if (ownsUnlock()) {
          publish({
            status: mobileErrorMessage(error, copy.sessionUnlockFailedStatus),
          });
        }
      } finally {
        if (activeUnlockEpoch === myUnlockEpoch) {
          activeUnlockEpoch = undefined;
        }
        if (myUnlockEpoch === unlockOperationEpoch && state.unlockLoading) {
          publish({ unlockLoading: false });
        }
      }
    },
    async refreshHome(current = state.session) {
      if (!current || !options.loadHome) return;
      await refreshHomeForSession(current, sessionLifecycleEpoch);
    },
    async recoverHomeSession(current) {
      const epoch = sessionLifecycleEpoch;
      const active = currentMatchingSession(current, epoch);
      if (!active) return;
      if (active === current) {
        await refreshHomeForSession(active, epoch, true);
        return;
      }
      // A product action can have rotated the active account's credential.
      // Adopt its latest stored session before using its refresh token.
      const accountId = state.activeAccountId;
      if (!accountId) return;
      const stored = await readMobileAccountSessionWithRetirement({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
        accountId,
      });
      if (stored.retired) notifyAccountScopesRetired([stored.retired], "session-invalidated");
      const session = stored.session;
      if (
        currentMatchingSession(current, epoch) !== active ||
        state.activeAccountId !== accountId ||
        !session ||
        currentMatchingSession(session, epoch) !== active ||
        session.accessToken !== current.accessToken ||
        session.refreshToken !== current.refreshToken
      ) return;
      publish({ session });
      await refreshHomeForSession(session, epoch, true);
    },
    async registerPushNotifications(current = state.session) {
      const registerPush = options.registerPush;
      if (!current || !registerPush) return;
      const epoch = sessionLifecycleEpoch;
      await enqueuePushOperation(async () => {
        const active = currentMatchingSession(current, epoch);
        if (!active) return;
        if (!options.nativeBridge.registerPushNotifications) {
          publish({ pushStatus: copy.pushUnavailableStatus });
          return;
        }
        const previousRegistration = state.pushRegistration;
        const regGen = ++pushRegistrationGeneration;
        let activeRegGen = regGen;
        publish({ pushLoading: true, pushStatus: copy.pushRegisteringStatus });
        let pendingRegistration: MobilePushRegistration | undefined;
        let timedOutInFlight = false;
        try {
          const nativeRegPromise =
            options.nativeBridge.registerPushNotifications({
              hostUrl: active.hostUrl,
              product: active.product,
            });
          const nativeRegResult = await settleWithinResult(
            nativeRegPromise,
            signOutCleanupTimeoutMs,
          );
          if (nativeRegResult.status === "timed-out") {
            void nativeRegPromise.catch(() => undefined);
            throw new Error("Push registration timed out.");
          }
          if (nativeRegResult.status === "rejected") {
            throw nativeRegResult.reason;
          }
          const registration = nativeRegResult.value;
          if (
            regGen !== pushRegistrationGeneration ||
            !currentMatchingSession(current, epoch)
          ) {
            return;
          }
          if (!registration) {
            publish({ pushStatus: copy.pushUnavailableStatus });
            return;
          }
          beginPendingPusher(active, registration, regGen, epoch);
          pendingRegistration = registration;
          const hostRegPromise = registerPush({
            session: active,
            registration,
          });
          const hostRegResult = await settleWithinResult(
            hostRegPromise,
            signOutCleanupTimeoutMs,
          );
          if (hostRegResult.status === "timed-out") {
            timedOutInFlight = true;
            void hostRegPromise.then(
              () => {
                void enqueuePushOperation(async () => {
                  if (
                    regGen === pushRegistrationGeneration &&
                    currentMatchingSession(current, epoch)
                  ) {
                    const activePrevious = state.pushRegistration;
                    if (
                      activePrevious &&
                      pushOwnershipKey(active, activePrevious) !==
                        pushOwnershipKey(active, registration)
                    ) {
                      await unregisterPusherIfUnowned(
                        active,
                        activePrevious,
                        regGen,
                      );
                      if (
                        regGen !== pushRegistrationGeneration ||
                        !currentMatchingSession(current, epoch)
                      ) {
                        await handleStalePusherSuccess(
                          active,
                          registration,
                          regGen,
                        );
                        return;
                      }
                      if (state.pushRegistration === activePrevious) {
                        publish({ pushRegistration: undefined });
                      }
                    }
                    if (
                      consumePendingNeedsReapply(active, registration, regGen)
                    ) {
                      clearPendingPusherAttempt(active, registration, regGen);
                      await reapplyActivePushRegistration(
                        active,
                        registration,
                        epoch,
                      );
                      return;
                    }
                    commitPusherOwnership(active, registration, regGen, epoch);
                    publish({
                      pushRegistration: registration,
                      pushStatus: copy.pushReadyStatus,
                    });
                    await flushOrphanedDeferredPushers();
                    return;
                  }
                  await handleStalePusherSuccess(active, registration, regGen);
                });
              },
              () => {
                void enqueuePushOperation(async () => {
                  await handleFailedPusherAttempt(active, registration, regGen);
                });
              },
            );
            throw new Error("Host push registration timed out.");
          }
          if (hostRegResult.status === "rejected") {
            throw hostRegResult.reason;
          }
          if (
            regGen !== pushRegistrationGeneration ||
            !currentMatchingSession(current, epoch)
          ) {
            await handleStalePusherSuccess(active, registration, regGen);
            return;
          }
          if (
            previousRegistration &&
            pushOwnershipKey(active, previousRegistration) !==
              pushOwnershipKey(active, registration)
          ) {
            await unregisterPusherIfUnowned(
              active,
              previousRegistration,
              regGen,
            );
            if (
              regGen !== pushRegistrationGeneration ||
              !currentMatchingSession(current, epoch)
            ) {
              await handleStalePusherSuccess(active, registration, regGen);
              return;
            }
            if (state.pushRegistration === previousRegistration) {
              publish({ pushRegistration: undefined });
            }
          }
          if (consumePendingNeedsReapply(active, registration, regGen)) {
            clearPendingPusherAttempt(active, registration, regGen);
            pendingRegistration = undefined;
            const repaired = await reapplyActivePushRegistration(
              active,
              registration,
              epoch,
            );
            activeRegGen = repaired.generation;
            if (repaired.outcome === "timed-out") {
              timedOutInFlight = true;
              throw new Error("Host push registration timed out.");
            }
            if (repaired.outcome === "failed") {
              throw repaired.error;
            }
            await flushOrphanedDeferredPushers();
            return;
          }
          commitPusherOwnership(active, registration, regGen, epoch);
          publish({
            pushRegistration: registration,
            pushStatus: copy.pushReadyStatus,
          });
          await flushOrphanedDeferredPushers();
        } catch (error) {
          if (pendingRegistration && !timedOutInFlight) {
            await handleFailedPusherAttempt(
              active,
              pendingRegistration,
              regGen,
            );
          }
          if (
            activeRegGen === pushRegistrationGeneration &&
            currentMatchingSession(current, epoch)
          ) {
            publish({
              pushStatus: mobileErrorMessage(error, copy.pushFailedStatus),
            });
          }
        } finally {
          if (
            activeRegGen === pushRegistrationGeneration &&
            currentMatchingSession(current, epoch)
          ) {
            publish({ pushLoading: false });
          }
        }
      });
    },
    async signOut() {
      const current = state.session ?? state.lockedSession;
      const activeId = state.activeAccountId;
      if (activeId) {
        await signOutAccountInternal(activeId, current);
        return;
      }
      await signOutAccountInternal(undefined, current);
    },
    async signOutAccount(accountId) {
      const active = accountId === state.activeAccountId;
      if (active) {
        await signOutAccountInternal(accountId, state.session ?? state.lockedSession);
        return;
      }
      if (pendingActivatingAccountId === accountId) {
        sessionActivationAttempt += 1;
        invalidateSessionLifecycle();
      }
      // Another saved account: revoke and forget it without touching the
      // active session.
      let session: MobileSession | undefined;
      const notifiedWhileLoading: MobileAccountSummary[] = [];
      try {
        const loaded = await readMobileAccountSessionWithRetirement({
          adapter: options.adapter,
          nativeBridge: options.nativeBridge,
          accountId,
        });
        if (loaded.retired) {
          // This removal is already committed. A later storage refusal must
          // not discard its fact or make us report the same row twice.
          notifiedWhileLoading.push(loaded.retired);
          notifyAccountScopesRetired([loaded.retired], "signed-out");
        }
        if (loaded.failure) throw loaded.failure.error;
        session = loaded.session;
      } catch {
        session = undefined;
      }
      let list: MobileAccountList;
      let retired: MobileAccountSummary[];
      try {
        const outcome = await enqueueSessionStorageOperation(async () => {
          const before = await loadAccountList();
          const after = await removeMobileAccountSession({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            accountId,
          });
          if (pendingActivatingAccountId === accountId) {
            sessionActivationAttempt += 1;
            invalidateSessionLifecycle();
          }
          return {
            list: after,
            retired: removedAccountRows(before, after).filter(
              (row) => !notifiedWhileLoading.some((r) => r.id === row.id),
            ),
          };
        });
        list = outcome.list;
        retired = outcome.retired;
      } catch (error) {
        publish({
          ...accountListState(await loadAccountList()),
          status: mobileErrorMessage(error, copy.signOutFailedStatus),
        });
        throw error;
      }
      publish({ ...accountListState(list), status: copy.signedOutStatus });
      notifyAccountScopesRetired(retired, "signed-out");
      if (session) {
        await settleWithin(
          revokeSessionBestEffort(session),
          signOutCleanupTimeoutMs,
        );
      }
    },
    async switchAccount(accountId) {
      await switchAccountInternal(accountId);
    },
    addAccount() {
      void clearPendingRetryHandoff();
      advanceConnectionEpoch();
      signInOperationEpoch += 1;
      connectionAbortController?.abort();
      connectionAbortController = undefined;
      publish({
        addingAccount: true,
        discovery: undefined,
        connectPayload: undefined,
        connectionRetryHost: undefined,
        connectionError: undefined,
        roundtripVerified: false,
        signInLoading: false,
        connectInput: "",
        status: copy.addAccountStatus,
      });
    },
    cancelAddAccount() {
      void clearPendingRetryHandoff();
      handoffLaunchGeneration += 1;
      const cancelledHandoffNonce = pendingHandoffNonce?.nonce;
      const cancelHandoffSequence = globalHandoffSaveSequence;
      rememberConsumedHandoffNonce(cancelledHandoffNonce);
      pendingHandoffNonce = undefined;
      void clearPendingHandoffNonce(
        cancelledHandoffNonce,
        cancelHandoffSequence,
      );
      advanceConnectionEpoch();
      signInOperationEpoch += 1;
      routeOperationEpoch += 1;
      connectionAbortController?.abort();
      connectionAbortController = undefined;
      publish({
        addingAccount: false,
        discovery: undefined,
        connectPayload: undefined,
        connectionRetryHost: undefined,
        connectionError: undefined,
        roundtripVerified: false,
        signInLoading: false,
        // A route that was waiting for this host is dropped with it, so it
        // does not open later when that host is chosen for another reason.
        pendingRoute: undefined,
        status: state.session ? "" : copy.initialStatus,
      });
    },
    async selectAction(actionId) {
      if (actionId === "direct-deploy") {
        await options.nativeBridge.openExternalUrl(
          createDirectDeployHref(options.adapter),
        );
        return {};
      }
      if (actionId === "host") {
        await controller.openHostCenter();
        return {};
      }
      if (actionId === "qr" && options.nativeBridge.scanConnectionPayload) {
        const scanEpoch = connectionEpoch;
        try {
          const payload = await options.nativeBridge.scanConnectionPayload();
          if (scanEpoch !== connectionEpoch) return {};
          if (payload) {
            controller.setConnectInput(payload);
            await controller.connectWithInput(payload);
            return {};
          }
        } catch (error) {
          if (scanEpoch !== connectionEpoch) return {};
          publish({
            status: mobileErrorMessage(error, copy.qrFallbackStatus),
          });
          return { focusInput: true };
        }
        if (scanEpoch !== connectionEpoch) return {};
      }
      publish({
        status:
          actionId === "qr" ? copy.qrFallbackStatus : copy.urlFallbackStatus,
      });
      return { focusInput: true };
    },
  };

  return controller;
}

function accountListState(list: MobileAccountList): {
  readonly accounts: readonly MobileAccountSummary[];
  readonly activeAccountId: string | undefined;
} {
  return { accounts: list.accounts, activeAccountId: list.activeId };
}

/** Saved rows in `before` that `after` no longer lists — retired scopes. */
function removedAccountRows(
  before: MobileAccountList,
  after: MobileAccountList,
): MobileAccountSummary[] {
  const kept = new Set(after.accounts.map((account) => account.id));
  return before.accounts.filter((account) => !kept.has(account.id));
}

async function settleWithin(
  operation: Promise<unknown>,
  timeoutMs: number,
): Promise<void> {
  await settleWithinResult(operation, timeoutMs);
}

async function settleWithinResult<Value>(
  operation: Promise<Value>,
  timeoutMs: number,
): Promise<
  | { readonly status: "fulfilled"; readonly value: Value }
  | { readonly status: "rejected"; readonly reason: unknown }
  | { readonly status: "timed-out" }
> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const wrapped = operation.then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
  const result = await Promise.race([
    wrapped,
    new Promise<{ readonly status: "timed-out" }>((resolve) => {
      timeout = setTimeout(() => resolve({ status: "timed-out" }), timeoutMs);
    }),
  ]);
  if (timeout !== undefined) clearTimeout(timeout);
  return result;
}

function normalizeOidcScopes(scopes: readonly string[] | undefined) {
  if (!scopes) return undefined;
  const normalized = scopes
    .flatMap((scope) => scope.trim().split(/\s+/u))
    .filter(Boolean);
  return normalized.length > 0 ? [...new Set(normalized)].join(" ") : undefined;
}

function sameHost(left: string, right: string): boolean {
  try {
    return normalizeHostUrl(left) === normalizeHostUrl(right);
  } catch {
    return false;
  }
}

function requireHostCapabilities(
  discovery: HostDiscovery,
  requiredCapabilities: readonly string[] | undefined,
): void {
  if (!requiredCapabilities?.length) return;
  if (requiredCapabilities.length > 128) {
    throw new Error("App requires too many host capability tokens.");
  }
  const required = new Set<string>();
  for (const token of requiredCapabilities) {
    if (
      token.length < 1 ||
      token.length > 128 ||
      token.trim() !== token ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(token)
    ) {
      throw new Error(`Invalid required host capability token: ${token}`);
    }
    if (required.has(token)) {
      throw new Error(`Duplicate required host capability token: ${token}`);
    }
    required.add(token);
  }
  const advertised = new Set(discovery.product?.capabilities ?? []);
  const missing = [...required].filter((token) => !advertised.has(token));
  if (missing.length > 0) {
    throw new Error(
      `Host is missing required capabilities: ${missing.join(", ")}.`,
    );
  }
}

function createClientCopy(
  options: CreateMobileClientControllerOptions,
): Required<MobileClientCopy> {
  const hostNoun = options.adapter.hostNoun;
  const homeLabel = options.homeLabel ?? "ホーム";
  // Defaults are Japanese to match the shell chrome this package already ships
  // (`solid-shell.tsx` labels, aria-labels and onboarding copy). English-facing
  // products override these through `copy`.
  return {
    initialStatus:
      options.copy?.initialStatus ??
      `${hostNoun}のURLまたは接続コードを入力してください。`,
    checkingStatus: options.copy?.checkingStatus ?? `${hostNoun}を確認しています…`,
    discoveredStatus: options.copy?.discoveredStatus ?? `${hostNoun}が見つかりました。`,
    connectFirstStatus:
      options.copy?.connectFirstStatus ?? `先に${hostNoun}へ接続してください。`,
    preparingSignInStatus:
      options.copy?.preparingSignInStatus ?? "サインインを準備しています…",
    openingSignInStatus:
      options.copy?.openingSignInStatus ?? "サインイン画面を開いています…",
    signedInStatus: options.copy?.signedInStatus ?? "サインインしました。",
    signInFailedStatus:
      options.copy?.signInFailedStatus ?? "サインインに失敗しました。",
    sessionRestoredStatus:
      options.copy?.sessionRestoredStatus ?? "セッションを復元しました。",
    sessionLockedStatus:
      options.copy?.sessionLockedStatus ??
      "保存されたセッションはロックされています。解除して続けてください。",
    startupFailedStatus:
      options.copy?.startupFailedStatus ?? "起動に失敗しました。",
    sessionUnlockingStatus:
      options.copy?.sessionUnlockingStatus ?? "セッションを解除しています…",
    sessionUnlockedStatus:
      options.copy?.sessionUnlockedStatus ?? "セッションを解除しました。",
    sessionUnlockUnavailableStatus:
      options.copy?.sessionUnlockUnavailableStatus ??
      "この端末ではセッションの解除を利用できません。",
    sessionUnlockFailedStatus:
      options.copy?.sessionUnlockFailedStatus ??
      "セッションの解除をキャンセルしました。",
    unlockSessionLabel: options.copy?.unlockSessionLabel ?? "セッションを解除",
    signedOutStatus: options.copy?.signedOutStatus ?? "サインアウトしました。",
    accountCleanupFailedStatus:
      options.copy?.accountCleanupFailedStatus ??
      "サインアウトしましたが、端末内データの整理に失敗しました。",
    qrFallbackStatus:
      options.copy?.qrFallbackStatus ??
      "QRコードの接続コードを貼り付けてください。",
    urlFallbackStatus:
      options.copy?.urlFallbackStatus ?? `${hostNoun}のURLを入力してください。`,
    homeLoadingStatus:
      options.copy?.homeLoadingStatus ?? `${homeLabel}を読み込んでいます…`,
    homeReadyStatus: options.copy?.homeReadyStatus ?? `${homeLabel}を表示しました。`,
    homeFailedStatus:
      options.copy?.homeFailedStatus ?? `${homeLabel}の読み込みに失敗しました。`,
    pushRegisteringStatus:
      options.copy?.pushRegisteringStatus ?? "プッシュ通知を登録しています…",
    pushReadyStatus:
      options.copy?.pushReadyStatus ?? "プッシュ通知を有効にしました。",
    pushUnavailableStatus:
      options.copy?.pushUnavailableStatus ??
      "この端末ではプッシュ通知を利用できません。",
    pushFailedStatus:
      options.copy?.pushFailedStatus ?? "プッシュ通知の登録に失敗しました。",
    pushTokenRefreshedStatus:
      options.copy?.pushTokenRefreshedStatus ??
      "プッシュ通知のトークンを更新しました。",
    pushNotificationReceivedStatus:
      options.copy?.pushNotificationReceivedStatus ?? "プッシュ通知を受信しました。",
    pushNotificationTappedStatus:
      options.copy?.pushNotificationTappedStatus ?? "プッシュ通知を開きました。",
    pushEventsFailedStatus:
      options.copy?.pushEventsFailedStatus ??
      "プッシュ通知のイベントを利用できません。",
    routePendingStatus:
      options.copy?.routePendingStatus ??
      "リクエストされた画面を開くにはサインインしてください。",
    routeOpenedStatus:
      options.copy?.routeOpenedStatus ?? "リクエストされた画面を開きました。",
    routeNeedsSessionStatus:
      options.copy?.routeNeedsSessionStatus ??
      "この画面を開く前にサインインしてください。",
    routeFailedStatus:
      options.copy?.routeFailedStatus ?? "画面を開けませんでした。",
    knownHostsLabel: options.copy?.knownHostsLabel ?? "最近の接続先",
    knownHostRemovedStatus:
      options.copy?.knownHostRemovedStatus ?? "接続先の履歴を削除しました。",
    knownHostsClearedStatus:
      options.copy?.knownHostsClearedStatus ?? "接続先の履歴を消去しました。",
    accountSwitchedStatus:
      options.copy?.accountSwitchedStatus ?? "アカウントを切り替えました。",
    accountMissingStatus:
      options.copy?.accountMissingStatus ??
      "保存したアカウントを開けませんでした。もう一度サインインしてください。",
    addAccountStatus:
      options.copy?.addAccountStatus ??
      `追加する${hostNoun}のURLまたは接続コードを入力してください。`,
    alreadyConnectedStatus:
      options.copy?.alreadyConnectedStatus ??
      `この${hostNoun}にはすでに接続しています。`,
    roundtripVerifiedStatus:
      options.copy?.roundtripVerifiedStatus ??
      "Takosumi から接続先を受け取りました。",
    completingSignInStatus:
      options.copy?.completingSignInStatus ?? "サインインを完了しています…",
    signOutFailedStatus:
      options.copy?.signOutFailedStatus ?? "サインアウトに失敗しました。",
    knownHostsUpdateFailedStatus:
      options.copy?.knownHostsUpdateFailedStatus ??
      "接続先の履歴を更新できませんでした。",
  };
}

function parseConnectInputForController(
  input: string,
  adapter: MobileProductAdapter,
  parseOptions: {
    readonly expectedScheme?: string;
    readonly strictCallback?: boolean;
    readonly allowedCallbackOrigins?: readonly string[];
    readonly allowLoopbackHost?: boolean;
  },
): MobileConnectPayload {
  if (parseOptions.strictCallback) {
    const callback = parseTakosumiConnectCallback({
      callbackUrl: input,
      adapter,
      allowedCallbackOrigins: parseOptions.allowedCallbackOrigins,
      allowLoopbackHost: Boolean(parseOptions.allowLoopbackHost),
    });
    return {
      ...callback.payload,
      ...(callback.runId ? { runId: callback.runId } : {}),
      ...(callback.capsuleId ? { capsuleId: callback.capsuleId } : {}),
    };
  }
  return parseMobileConnectInputWithOptions(input, parseOptions);
}

function isDefinitiveSessionRefreshInvalidation(
  error: unknown,
  force: boolean,
): boolean {
  if (error instanceof MobileSessionRefreshError) {
    return error.rejected === true;
  }
  if (force) return false;
  if (!(error instanceof Error)) return false;
  return (
    error.message === "Mobile session has no refresh token." ||
    error.message === "Mobile session has no OIDC issuer." ||
    error.message === "Mobile session is missing its OIDC client id." ||
    error.message === "Mobile session product does not match this app."
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function shouldLockRestoredSession(
  options: CreateMobileClientControllerOptions,
  session: MobileSession,
): Promise<boolean> {
  const mode = sessionUnlockMode(options);
  if (mode === "off") return false;
  if (mode === "if-available") {
    if (
      !options.nativeBridge.capabilities.biometricAuth ||
      !options.nativeBridge.authenticateBiometric
    ) {
      return false;
    }
    if (options.nativeBridge.checkBiometricAvailable) {
      const available = await options.nativeBridge
        .checkBiometricAvailable()
        .catch(() => false);
      if (!available) return false;
    }
  }
  return Boolean(session.accessToken || session.refreshToken);
}

function sessionUnlockMode(
  options: CreateMobileClientControllerOptions,
): "off" | "if-available" | "required" {
  return options.sessionUnlock?.restoreMode ?? "off";
}

function samePushRegistration(
  left: MobilePushRegistration,
  right: MobilePushRegistration,
): boolean {
  return (
    left.token === right.token &&
    left.provider === right.provider &&
    left.environment === right.environment
  );
}

function resolveSessionUnlockPrompt(
  unlock: MobileSessionUnlockOptions | undefined,
  session: MobileSession,
): MobileBiometricPrompt {
  const prompt =
    typeof unlock?.prompt === "function"
      ? unlock.prompt(session)
      : unlock?.prompt;
  return (
    prompt ?? {
      message: `Unlock ${session.product} mobile session`,
      allowDeviceCredential: true,
    }
  );
}
