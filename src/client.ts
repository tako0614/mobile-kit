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
  completeMobileOidcSignIn,
  ensureFreshMobileSession,
  isOidcCallbackPayload,
  isOidcCallbackPayloadForAdapter,
  matchesPendingMobileAuthRedirect,
  MobileSessionRefreshError,
  mobileAuthRequestStorageKey,
  refreshMobileSession,
  revokeMobileHostSession,
  revokeMobileOidcSession,
  signInWithMobilePassword,
} from "./auth.ts";
import {
  loadMobileAccounts,
  readMobileAccountSessionWithRetirement,
  removeMobileAccountSession,
  removeMobileAccountSessionFor,
  saveMobileAccountSession,
  setActiveMobileAccount,
} from "./accounts.ts";
import { deleteCredentialFromStores } from "./credential-store.ts";
import { discoverHost } from "./discovery.ts";
import {
  parseMobileConnectInputWithOptions,
  parseMobileRouteInput,
} from "./handoff.ts";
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
  type MobileHostRouteHandoff,
} from "./url.ts";

const HANDOFF_NONCE_TTL_MS = 30 * 60 * 1000;

interface PendingHandoffNonceRecord {
  readonly nonce: string;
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

export function createMobileClientController<Home = unknown>(
  options: CreateMobileClientControllerOptions<Home>,
): MobileClientController<Home> {
  const signOutCleanupTimeoutMs = 5_000;
  const now = options.now ?? Date.now;
  const handoffNonceStorageKey = `takos.mobile.handoff_nonce.${options.adapter.product}`;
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
    unlockLoading: false,
    homeStatus: "",
    homeLoading: false,
    pushStatus: "",
    pushLoading: false,
  };
  let pendingHandoffNonce: PendingHandoffNonceRecord | undefined;
  let pendingRetryHandoff:
    | {
        readonly hostUrl: string;
        readonly handoffNonce?: string;
        readonly setupTicket?: string;
        readonly product?: MobileProductKind;
      }
    | undefined;
  let launchPayloadUnlisten: (() => void | Promise<void>) | undefined;
  let launchPayloadRemoval: Promise<void> | undefined;
  // A native registration can outlive stop() before returning its removal
  // handle. Serialize registration/retirement, including that late handle.
  let launchPayloadRegistration: Promise<void> = Promise.resolve();
  let startLifecycleEpoch = 0;
  let pushEventUnlisteners: Array<() => void | Promise<void>> = [];
  let sessionLifecycleEpoch = 0;
  let sessionStorageQueue: Promise<void> = Promise.resolve();
  let pushOperationQueue: Promise<void> = Promise.resolve();
  let connectionEpoch = 0;
  let connectionAbortController: AbortController | undefined;
  let started = false;

  function publish(next: Partial<MobileClientState<Home>>) {
    state = { ...state, ...next };
    const snapshot = controller.getState();
    for (const listener of listeners) listener(snapshot);
  }

  async function savePendingHandoffNonce(nonce: string) {
    const record: PendingHandoffNonceRecord = {
      nonce,
      expiresAt: now() + HANDOFF_NONCE_TTL_MS,
    };
    pendingHandoffNonce = record;
    try {
      await options.nativeBridge.storage?.set(
        handoffNonceStorageKey,
        JSON.stringify(record),
      );
    } catch {
      // Ephemeral verification token: keep the in-memory copy even if
      // device-persistent storage is unavailable.
    }
  }

  async function clearPendingHandoffNonce(expectedNonce?: string) {
    if (expectedNonce !== undefined) {
      if (
        pendingHandoffNonce &&
        !constantTimeStringEqual(pendingHandoffNonce.nonce, expectedNonce)
      ) {
        return;
      }
      if (!pendingHandoffNonce) {
        try {
          const raw = await options.nativeBridge.storage?.get(
            handoffNonceStorageKey,
          );
          if (raw) {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            const storedNonce = parseTakosumiAppHandoffNonce(parsed.nonce);
            if (
              storedNonce &&
              !constantTimeStringEqual(storedNonce, expectedNonce)
            ) {
              return;
            }
          }
        } catch {
          // Proceed with clearing corrupt persisted record.
        }
      }
    }
    pendingHandoffNonce = undefined;
    try {
      await options.nativeBridge.storage?.delete(handoffNonceStorageKey);
    } catch {
      // Best-effort cleanup of non-credential ephemeral state.
    }
  }

  async function loadPendingHandoffNonce(): Promise<
    PendingHandoffNonceRecord | undefined
  > {
    let record = pendingHandoffNonce;
    if (!record) {
      try {
        const raw = await options.nativeBridge.storage?.get(
          handoffNonceStorageKey,
        );
        if (raw) {
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          const parsedNonce = parseTakosumiAppHandoffNonce(parsed.nonce);
          if (
            parsedNonce &&
            typeof parsed.expiresAt === "number" &&
            Number.isFinite(parsed.expiresAt)
          ) {
            record = { nonce: parsedNonce, expiresAt: parsed.expiresAt };
          } else {
            await clearPendingHandoffNonce();
            return undefined;
          }
        }
      } catch {
        await clearPendingHandoffNonce();
        return undefined;
      }
    }
    if (!record) return undefined;
    if (now() > record.expiresAt) {
      await clearPendingHandoffNonce();
      return undefined;
    }
    return record;
  }

  async function consumeMatchingHandoffNonce(
    candidate: string | undefined,
  ): Promise<boolean> {
    if (!candidate) return false;
    const pending = await loadPendingHandoffNonce();
    if (!pending) return false;
    if (!constantTimeStringEqual(pending.nonce, candidate)) return false;
    await clearPendingHandoffNonce(pending.nonce);
    return true;
  }

  async function clearSessionAfterRefreshFailure(
    error: unknown,
    expectedEpoch: number,
    failed: MobileSession,
  ) {
    if (expectedEpoch !== sessionLifecycleEpoch) return;
    const epoch = invalidateSessionLifecycle();
    await stopPushEventListeners();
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
      connectionRetryHost: undefined,
      connectionError: undefined,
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
  }

  async function freshenSession(
    next: MobileSession,
    expectedEpoch: number,
    force = false,
  ): Promise<MobileSession> {
    try {
      const refresh = force ? refreshMobileSession : ensureFreshMobileSession;
      const session = await refresh({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
        session: next,
        persistSession: false,
        fetch: options.fetch,
      });
      // The issuer rotated the refresh token, so the new tokens are kept for
      // that account even if the user switched meanwhile; an account signed
      // out during the refresh is not brought back.
      if (session !== next) await persistRefreshedSession(session);
      return session;
    } catch (error) {
      if (error instanceof MobileSessionRefreshError && !error.rejected) {
        // Transient: keep the saved session; the user can retry.
        if (expectedEpoch === sessionLifecycleEpoch) {
          publish({ status: mobileErrorMessage(error, copy.signInFailedStatus) });
        }
        throw error;
      }
      if (force && !(error instanceof MobileSessionRefreshError && error.rejected)) throw error;
      await clearSessionAfterRefreshFailure(error, expectedEpoch, next);
      throw error;
    }
  }

  async function activateSession(
    next: MobileSession,
    message: string,
    expectedEpoch = sessionLifecycleEpoch,
  ) {
    if (expectedEpoch !== sessionLifecycleEpoch) return;
    const previousSession = state.session;
    const previousPushRegistration = state.pushRegistration;
    const replacedSession = Boolean(previousSession);
    const epoch = invalidateSessionLifecycle();
    await stopPushEventListeners();
    if (epoch !== sessionLifecycleEpoch) return;

    let session: MobileSession;
    try {
      session = await freshenSession(next, epoch);
    } catch {
      return;
    }
    if (epoch !== sessionLifecycleEpoch) return;
    if (previousSession && previousPushRegistration) {
      await unregisterPushBestEffort(previousSession, previousPushRegistration);
      if (epoch !== sessionLifecycleEpoch) return;
    }
    const knownHosts = await rememberKnownHost(session);
    const accountList = accountListState(await loadAccountList());
    if (epoch !== sessionLifecycleEpoch) return;
    publish({
      session,
      knownHosts,
      ...accountList,
      // The host just signed in to (or switched to) is no longer "another host":
      // keep a discovery only when it names a different host, such as a connect
      // link that arrived meanwhile.
      ...(state.discovery && sameHost(state.discovery.hostUrl, session.hostUrl)
        ? {
            discovery: undefined,
            connectPayload: undefined,
            roundtripVerified: false,
          }
        : {}),
      addingAccount: false,
      connectionRetryHost: undefined,
      connectionError: undefined,
      lockedSession: undefined,
      unlockLoading: false,
      lastPushNotification: undefined,
      ...(replacedSession
        ? { pushRegistration: undefined, pushStatus: "" }
        : {}),
      status: message,
    });
    await refreshHomeForSession(session, epoch);
    if (!currentMatchingSession(session, epoch)) return;
    await controller.registerPushNotifications(session);
    if (!currentMatchingSession(session, epoch)) return;
    await startPushEventListeners(session, epoch);
    if (!currentMatchingSession(session, epoch)) return;
    await openPendingRoute(session);
  }

  function invalidateSessionLifecycle(): number {
    sessionLifecycleEpoch += 1;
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
  ): Promise<boolean> {
    return await enqueueSessionStorageOperation(async () => {
      if (expectedEpoch !== sessionLifecycleEpoch) return false;
      await saveMobileAccountSession({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
        session,
        activate: true,
      });
      return true;
    });
  }

  async function persistRefreshedSession(session: MobileSession) {
    const saved = await enqueueSessionStorageOperation(async () =>
      await saveMobileAccountSession({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
        session,
        activate: false,
        onlyIfExisting: true,
      }),
    );
    // Signed out during the refresh: revoke the rotated tokens.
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

  async function unregisterPushBestEffort(
    session: MobileSession,
    registration: MobilePushRegistration,
  ) {
    if (!options.unregisterPush) return;
    try {
      await options.unregisterPush({ session, registration });
    } catch {
      // A failed cleanup must not restore or roll back a newer lifecycle.
      // Provider rejection and host retention remain the final backstop.
    }
  }

  async function unregisterNativePushBestEffort() {
    try {
      await options.nativeBridge.unregisterPushNotifications?.();
    } catch {
      // Provider cleanup is best effort. A later registration obtains the
      // current provider identity and host retention bounds stale rows.
    }
  }

  async function stopPushEventListeners() {
    const unlisteners = pushEventUnlisteners;
    pushEventUnlisteners = [];
    await stopRegisteredPushEventListeners(unlisteners);
  }

  async function stopRegisteredPushEventListeners(
    unlisteners: Array<() => void | Promise<void>>,
  ) {
    await Promise.allSettled(
      unlisteners.map(async (unlisten) => {
        await unlisten();
      }),
    );
  }

  async function startPushEventListeners(
    session: MobileSession,
    epoch = sessionLifecycleEpoch,
  ) {
    await stopPushEventListeners();
    if (!currentMatchingSession(session, epoch)) return;
    const nextUnlisteners: Array<() => void | Promise<void>> = [];
    const bridge = options.nativeBridge;
    try {
      if (bridge.onPushNotificationReceived) {
        nextUnlisteners.push(
          await bridge.onPushNotificationReceived((notification) => {
            void handlePushNotificationEvent(
              session,
              epoch,
              "received",
              notification,
            );
          }),
        );
        if (!currentMatchingSession(session, epoch)) {
          await stopRegisteredPushEventListeners(nextUnlisteners);
          return;
        }
      }
      if (bridge.onPushNotificationTapped) {
        nextUnlisteners.push(
          await bridge.onPushNotificationTapped((notification) => {
            void handlePushNotificationEvent(
              session,
              epoch,
              "tapped",
              notification,
            );
          }),
        );
        if (!currentMatchingSession(session, epoch)) {
          await stopRegisteredPushEventListeners(nextUnlisteners);
          return;
        }
      }
      if (bridge.onPushTokenRefresh && options.registerPush) {
        nextUnlisteners.push(
          await bridge.onPushTokenRefresh(
            {
              hostUrl: session.hostUrl,
              product: session.product,
            },
            (registration) => {
              void handlePushTokenRefresh(session, epoch, registration);
            },
          ),
        );
        if (!currentMatchingSession(session, epoch)) {
          await stopRegisteredPushEventListeners(nextUnlisteners);
          return;
        }
      }
      pushEventUnlisteners = nextUnlisteners;
    } catch (error) {
      await stopRegisteredPushEventListeners(nextUnlisteners);
      if (currentMatchingSession(session, epoch)) {
        publish({
          pushStatus: mobileErrorMessage(error, copy.pushEventsFailedStatus),
        });
      }
    }
  }

  function currentMatchingSession(
    session: MobileSession,
    epoch = sessionLifecycleEpoch,
  ) {
    if (epoch !== sessionLifecycleEpoch) return undefined;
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
      if (
        previousRegistration &&
        samePushRegistration(previousRegistration, registration)
      ) {
        publish({ pushStatus: copy.pushTokenRefreshedStatus });
        return;
      }
      publish({
        pushLoading: true,
        pushStatus: copy.pushRegisteringStatus,
      });
      try {
        await options.registerPush({ session: current, registration });
        if (!currentMatchingSession(session, epoch)) {
          await unregisterPushBestEffort(current, registration);
          return;
        }
        if (
          previousRegistration &&
          !samePushRegistration(previousRegistration, registration)
        ) {
          await unregisterPushBestEffort(current, previousRegistration);
          if (!currentMatchingSession(session, epoch)) {
            await unregisterPushBestEffort(current, registration);
            return;
          }
        }
        publish({
          pushRegistration: registration,
          pushStatus: copy.pushTokenRefreshedStatus,
        });
      } catch (error) {
        if (currentMatchingSession(session, epoch)) {
          publish({
            pushStatus: mobileErrorMessage(error, copy.pushFailedStatus),
          });
        }
      } finally {
        if (currentMatchingSession(session, epoch)) {
          publish({ pushLoading: false });
        }
      }
    });
  }

  async function openPendingRoute(session: MobileSession) {
    const pendingRoute = state.pendingRoute;
    if (!pendingRoute || !routeMatchesSession(pendingRoute, session)) return;
    await openRoutePayload(pendingRoute);
  }

  let homeRefresh: {
    session: MobileSession;
    epoch: number;
    forced: boolean;
    pending: Promise<void>;
  } | undefined;

  async function refreshHomeForSession(current: MobileSession, epoch: number, forced = false) {
    if (!options.loadHome || !currentMatchingSession(current, epoch)) return;
    if (forced && (state.session !== current || !current.refreshToken || !current.oidcIssuer)) return;
    const existing = homeRefresh;
    if (existing?.session === current && existing.epoch === epoch) {
      await existing.pending;
      if (!forced || existing.forced || epoch !== sessionLifecycleEpoch || state.session !== current) return;
    }
    if (homeRefresh && homeRefresh.epoch === epoch && homeRefresh.session === current) {
      await homeRefresh.pending;
      return;
    }
    const pending = loadHomeForSession(current, epoch, forced, options.loadHome);
    homeRefresh = { session: current, epoch, forced, pending };
    try {
      await pending;
    } finally {
      if (homeRefresh?.pending === pending) homeRefresh = undefined;
    }
  }

  async function loadHomeForSession(
    current: MobileSession,
    epoch: number,
    forced: boolean,
    loadHome: NonNullable<CreateMobileClientControllerOptions<Home>["loadHome"]>,
  ) {
    publish({ homeLoading: true, homeStatus: copy.homeLoadingStatus });
    try {
      const session = await freshenSession(current, epoch, forced);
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

  async function openRoutePayload(route: MobileRoutePayload) {
    const current = state.session;
    if (current && routeMatchesSession(route, current)) {
      try {
        await openMobileHostRoute(options.openHostRoute, current, route.path);
        publish({
          pendingRoute: undefined,
          status: copy.routeOpenedStatus,
        });
      } catch (error) {
        publish({
          pendingRoute: route,
          status: mobileErrorMessage(error, copy.routeFailedStatus),
        });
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
        publish({ pendingRoute: route, status: copy.routePendingStatus });
        await controller.switchAccount(saved.id);
        return;
      }
      publish({
        pendingRoute: route,
        connectInput: route.hostUrl,
        status: copy.routePendingStatus,
      });
      const outcome = await connectToInput(route.hostUrl, true);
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

  async function removeKnownHost(hostUrl: string) {
    try {
      return await removeMobileKnownHost({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
        hostUrl,
      });
    } catch {
      return state.knownHosts;
    }
  }

  async function clearKnownHostList() {
    try {
      return await clearMobileKnownHosts({
        adapter: options.adapter,
        nativeBridge: options.nativeBridge,
      });
    } catch {
      return state.knownHosts;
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
    parseOptions: { readonly expectedScheme?: string } = {},
    updateConnectInputFromHost = false,
  ): Promise<"discovered" | "already-connected" | "failed" | "superseded"> {
    const connectEpoch = ++connectionEpoch;
    connectionAbortController?.abort();
    const abortController = new AbortController();
    connectionAbortController = abortController;
    const previousRetryHandoff = pendingRetryHandoff;
    pendingRetryHandoff = undefined;
    publish({
      status: copy.checkingStatus,
      connectPayload: undefined,
      roundtripVerified: false,
      discovery: undefined,
      connectionRetryHost: undefined,
      connectionError: undefined,
      ...(preservePendingRoute ? {} : { pendingRoute: undefined }),
    });
    let retryHost: string | undefined;
    let retryHandoffNonce: string | undefined;
    let retrySetupTicket: string | undefined;
    let retryProduct: MobileProductKind | undefined;
    try {
      const payload = parseMobileConnectInputWithOptions(input, parseOptions);
      const matchingRetry =
        previousRetryHandoff &&
        previousRetryHandoff.hostUrl === payload.hostUrl
          ? previousRetryHandoff
          : undefined;
      const effectiveHandoffNonce =
        payload.handoffNonce ?? matchingRetry?.handoffNonce;
      const effectiveSetupTicket =
        payload.setupTicket ?? matchingRetry?.setupTicket;
      const effectiveProduct = payload.product ?? matchingRetry?.product;
      const effectivePayload: MobileConnectPayload = {
        hostUrl: payload.hostUrl,
        product: effectiveProduct,
        setupTicket: effectiveSetupTicket,
        ...(effectiveHandoffNonce
          ? { handoffNonce: effectiveHandoffNonce }
          : {}),
      };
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
      const connected = state.session ?? state.lockedSession;
      if (
        connected &&
        !state.addingAccount &&
        normalizeHostUrl(connected.hostUrl) === effectivePayload.hostUrl
      ) {
        if (effectivePayload.handoffNonce) {
          await consumeMatchingHandoffNonce(effectivePayload.handoffNonce);
        }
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
      const roundtripVerified = await consumeMatchingHandoffNonce(
        effectivePayload.handoffNonce,
      );
      if (connectEpoch !== connectionEpoch) return "superseded";
      publish({
        connectPayload: effectivePayload,
        roundtripVerified,
        discovery,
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
      if (
        canRetry &&
        retryHost &&
        (retryHandoffNonce || retrySetupTicket || retryProduct)
      ) {
        pendingRetryHandoff = {
          hostUrl: retryHost,
          ...(retryHandoffNonce ? { handoffNonce: retryHandoffNonce } : {}),
          ...(retrySetupTicket ? { setupTicket: retrySetupTicket } : {}),
          ...(retryProduct ? { product: retryProduct } : {}),
        };
      }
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

  async function signOutAccountInternal(
    accountId: string | undefined,
    currentSession: MobileSession | undefined,
  ) {
    const currentPushRegistration = state.pushRegistration;
    pendingRetryHandoff = undefined;
    connectionEpoch += 1;
    connectionAbortController?.abort();
    connectionAbortController = undefined;
    invalidateSessionLifecycle();
    publish({
      connectPayload: undefined,
      roundtripVerified: false,
      discovery: undefined,
      connectionRetryHost: undefined,
      connectionError: undefined,
      pendingRoute: undefined,
      session: undefined,
      lockedSession: undefined,
      unlockLoading: false,
      addingAccount: false,
      home: undefined,
      homeStatus: "",
      homeLoading: false,
      pushRegistration: undefined,
      lastPushNotification: undefined,
      pushStatus: "",
      pushLoading: false,
      status: copy.signedOutStatus,
    });

    const listenerCleanup = stopPushEventListeners();
    const revocation = currentSession
      ? revokeSessionBestEffort(currentSession)
      : Promise.resolve();
    const pushCleanup = enqueuePushOperation(async () => {
      await Promise.allSettled([
        currentSession && currentPushRegistration
          ? unregisterPushBestEffort(currentSession, currentPushRegistration)
          : Promise.resolve(),
        unregisterNativePushBestEffort(),
      ]);
    });
    const { list, retired } = await enqueueSessionStorageOperation(async () => {
      const before = await loadAccountList();
      await deleteCredentialFromStores(
        options.nativeBridge,
        mobileAuthRequestStorageKey(options.adapter),
      );
      let list: MobileAccountList;
      if (accountId) {
        list = await removeMobileAccountSession({
          adapter: options.adapter,
          nativeBridge: options.nativeBridge,
          accountId,
        });
      } else if (currentSession) {
        list = await removeMobileAccountSessionFor({
          adapter: options.adapter,
          nativeBridge: options.nativeBridge,
          session: currentSession,
        });
      } else {
        list = before;
      }
      return { list, retired: removedAccountRows(before, list) };
    });
    publish(accountListState(list));
    notifyAccountScopesRetired(retired, "signed-out");
    await settleWithin(
      Promise.allSettled([listenerCleanup, pushCleanup, revocation]),
      signOutCleanupTimeoutMs,
    );
    // Continue with the most recently used remaining account, if any.
    const next = list.accounts[0];
    if (next && !state.session && !state.lockedSession && !state.addingAccount) {
      await controller.switchAccount(next.id);
    }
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
      pendingRetryHandoff = undefined;
      connectionEpoch += 1;
      connectionAbortController?.abort();
      connectionAbortController = undefined;
      publish({
        connectInput: input,
        connectionRetryHost: undefined,
        connectionError: undefined,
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
      const startEpoch = sessionLifecycleEpoch;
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
                if (ownsStart() && acceptingPayloads) {
                  void controller.handleLaunchPayload(payload);
                }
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
        if (startEpoch !== sessionLifecycleEpoch) return;
        if (existingSession) {
          if (shouldLockRestoredSession(options, existingSession)) {
            publish({
              lockedSession: existingSession,
              status: copy.sessionLockedStatus,
            });
          } else {
            await activateSession(
              existingSession,
              copy.sessionRestoredStatus,
              startEpoch,
            );
          }
        }

        if (!ownsStart()) return;
        if (startEpoch !== sessionLifecycleEpoch && !state.session) return;
        // A retry that made it here recovered: drop the failure status so
        // the settled screen stops showing the startup failure text.
        if (state.status === copy.startupFailedStatus) {
          publish({ status: copy.initialStatus });
        }
        const payload = await options.nativeBridge.getLaunchPayload();
        if (!ownsStart()) return;
        if (payload) await controller.handleLaunchPayload(payload);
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
      }
    },
    stop() {
      startLifecycleEpoch += 1;
      pendingRetryHandoff = undefined;
      connectionEpoch += 1;
      connectionAbortController?.abort();
      connectionAbortController = undefined;
      invalidateSessionLifecycle();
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
      if (
        isOidcCallbackPayloadForAdapter(payload, options.adapter) ||
        (isOidcCallbackPayload(payload) &&
          (await matchesPendingMobileAuthRedirect({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            callbackUrl: payload,
          })))
      ) {
        await controller.completeSignIn(payload);
        return;
      }
      try {
        const route = parseMobileRouteInput(payload, options.adapter);
        if (route) {
          await openRoutePayload(route);
          return;
        }
      } catch (error) {
        publish({
          status: mobileErrorMessage(error, copy.routeFailedStatus),
        });
        return;
      }
      await connectToInput(
        payload,
        false,
        { expectedScheme: options.adapter.mobileScheme },
        true,
      );
    },
    async connect() {
      await controller.connectWithInput(state.connectInput);
    },
    async connectWithInput(input) {
      await connectToInput(input);
    },
    async connectKnownHost(hostUrl) {
      const preservedRetry = pendingRetryHandoff;
      controller.setConnectInput(hostUrl);
      if (preservedRetry && preservedRetry.hostUrl === hostUrl) {
        pendingRetryHandoff = preservedRetry;
      }
      await connectToInput(hostUrl);
    },
    async forgetKnownHost(hostUrl) {
      publish({
        knownHosts: await removeKnownHost(hostUrl),
        status: copy.knownHostRemovedStatus,
      });
    },
    async clearKnownHosts() {
      publish({
        knownHosts: await clearKnownHostList(),
        status: copy.knownHostsClearedStatus,
      });
    },
    async openHostCenter(input) {
      const originOverride =
        input?.hostCenterOrigin !== undefined
          ? input.hostCenterOrigin
          : state.hostCenterOriginOverride;
      const handoffNonce = createHandoffNonce();
      const href = createHostCenterHref({
        adapter: options.adapter,
        returnUri: createMobileReturnUri(options.adapter),
        handoffNonce,
        hostCenterOriginOverride: originOverride,
      });
      await savePendingHandoffNonce(handoffNonce);
      const openSystem =
        options.nativeBridge.openSystemUrl ??
        options.nativeBridge.openExternalUrl;
      try {
        await openSystem(href);
      } catch (error) {
        await clearPendingHandoffNonce(handoffNonce);
        throw error;
      }
    },
    async startSignIn() {
      const current = state.discovery;
      if (!current) {
        publish({ status: copy.connectFirstStatus });
        return { focusInput: true };
      }
      publish({ status: copy.preparingSignInStatus });
      try {
        const custom = options.customSignIn?.handles(current)
          ? options.customSignIn
          : undefined;
        const result = custom
          ? await custom.begin({
              discovery: current,
              nativeBridge: options.nativeBridge,
              fetch: options.fetch,
            })
          : await beginMobileOidcSignIn({
              adapter: options.adapter,
              discovery: current,
              nativeBridge: options.nativeBridge,
              scope: normalizeOidcScopes(
                options.oidcScopes ?? options.adapter.oidcScopes,
              ),
              fetch: options.fetch,
            });
        publish({ status: copy.openingSignInStatus });
        await options.nativeBridge.openExternalUrl(result.authorizationUrl);
      } catch (error) {
        publish({
          status: mobileErrorMessage(error, copy.signInFailedStatus),
        });
      }
      return {};
    },
    async signInWithPassword(password) {
      const current = state.discovery;
      if (!current) {
        publish({ status: copy.connectFirstStatus });
        return;
      }
      const completionEpoch = sessionLifecycleEpoch;
      publish({ status: copy.preparingSignInStatus });
      try {
        const session = await signInWithMobilePassword({
          adapter: options.adapter,
          discovery: current,
          nativeBridge: options.nativeBridge,
          password,
          persistSession: false,
          fetch: options.fetch,
        });
        if (!(await commitSignedInSession(session, completionEpoch))) return;
        await activateSession(session, copy.signedInStatus, completionEpoch);
      } catch (error) {
        if (completionEpoch === sessionLifecycleEpoch) {
          publish({
            status: mobileErrorMessage(error, copy.signInFailedStatus),
          });
        }
      }
    },
    async completeSignIn(callbackUrl) {
      const completionEpoch = sessionLifecycleEpoch;
      publish({ status: "Completing sign-in..." });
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
        if (!(await commitSignedInSession(session, completionEpoch))) return;
        await activateSession(session, copy.signedInStatus, completionEpoch);
      } catch (error) {
        if (completionEpoch === sessionLifecycleEpoch) {
          publish({
            status: mobileErrorMessage(error, copy.signInFailedStatus),
          });
        }
      }
    },
    async unlockSession() {
      const current = state.lockedSession;
      if (!current) return;
      const unlockEpoch = sessionLifecycleEpoch;
      const unlocker = options.nativeBridge.authenticateBiometric;
      if (!options.nativeBridge.capabilities.biometricAuth || !unlocker) {
        if (sessionUnlockMode(options) === "required") {
          publish({ status: copy.sessionUnlockUnavailableStatus });
          return;
        }
        publish({ lockedSession: undefined });
        await activateSession(current, copy.sessionRestoredStatus, unlockEpoch);
        return;
      }
      publish({
        unlockLoading: true,
        status: copy.sessionUnlockingStatus,
      });
      try {
        const authenticated = await unlocker(
          resolveSessionUnlockPrompt(options.sessionUnlock, current),
        );
        if (!authenticated) {
          if (unlockEpoch === sessionLifecycleEpoch) {
            publish({ status: copy.sessionUnlockFailedStatus });
          }
          return;
        }
        if (unlockEpoch !== sessionLifecycleEpoch) return;
        publish({ lockedSession: undefined });
        await activateSession(current, copy.sessionUnlockedStatus, unlockEpoch);
      } catch (error) {
        if (unlockEpoch === sessionLifecycleEpoch) {
          publish({
            status: mobileErrorMessage(error, copy.sessionUnlockFailedStatus),
          });
        }
      } finally {
        if (unlockEpoch === sessionLifecycleEpoch) {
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
        publish({ pushLoading: true, pushStatus: copy.pushRegisteringStatus });
        try {
          const registration =
            await options.nativeBridge.registerPushNotifications({
              hostUrl: active.hostUrl,
              product: active.product,
            });
          if (!currentMatchingSession(current, epoch)) return;
          if (!registration) {
            publish({ pushStatus: copy.pushUnavailableStatus });
            return;
          }
          await registerPush({ session: active, registration });
          if (!currentMatchingSession(current, epoch)) {
            await unregisterPushBestEffort(active, registration);
            return;
          }
          publish({
            pushRegistration: registration,
            pushStatus: copy.pushReadyStatus,
          });
        } catch (error) {
          if (currentMatchingSession(current, epoch)) {
            publish({
              pushStatus: mobileErrorMessage(error, copy.pushFailedStatus),
            });
          }
        } finally {
          if (currentMatchingSession(current, epoch)) {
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
      const { list, retired } = await enqueueSessionStorageOperation(
        async () => {
          const before = await loadAccountList();
          const after = await removeMobileAccountSession({
            adapter: options.adapter,
            nativeBridge: options.nativeBridge,
            accountId,
          });
          return { list: after, retired: removedAccountRows(before, after)
            .filter((row) => !notifiedWhileLoading.some((retired) => retired.id === row.id)) };
        },
      );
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
      if (accountId === state.activeAccountId && (state.session || state.lockedSession)) {
        publish({
          addingAccount: false,
          discovery: undefined,
          connectPayload: undefined,
          roundtripVerified: false,
        });
        return;
      }
      const switchEpoch = sessionLifecycleEpoch;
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
        publish({
          ...accountListState(await loadAccountList()),
          status: mobileErrorMessage(error, copy.accountMissingStatus),
        });
        return;
      }
      if (switchEpoch !== sessionLifecycleEpoch) return;
      if (!target) {
        publish({
          ...accountListState(await loadAccountList()),
          status: copy.accountMissingStatus,
        });
        return;
      }
      const list = await enqueueSessionStorageOperation(async () =>
        await setActiveMobileAccount({
          adapter: options.adapter,
          nativeBridge: options.nativeBridge,
          accountId,
        }),
      );
      if (switchEpoch !== sessionLifecycleEpoch) return;
      connectionEpoch += 1;
      connectionAbortController?.abort();
      connectionAbortController = undefined;
      publish({
        ...accountListState(list),
        addingAccount: false,
        discovery: undefined,
        connectPayload: undefined,
        connectionRetryHost: undefined,
        connectionError: undefined,
        roundtripVerified: false,
        home: undefined,
        homeStatus: "",
      });
      // The app-wide lock still applies: a locked app stays locked and the
      // unlock opens the account just chosen.
      if (state.lockedSession && !state.session) {
        publish({ lockedSession: target, status: copy.sessionLockedStatus });
        return;
      }
      await activateSession(target, copy.accountSwitchedStatus, switchEpoch);
    },
    addAccount() {
      pendingRetryHandoff = undefined;
      connectionEpoch += 1;
      connectionAbortController?.abort();
      connectionAbortController = undefined;
      publish({
        addingAccount: true,
        discovery: undefined,
        connectPayload: undefined,
        connectionRetryHost: undefined,
        connectionError: undefined,
        roundtripVerified: false,
        connectInput: "",
        status: copy.addAccountStatus,
      });
    },
    cancelAddAccount() {
      pendingRetryHandoff = undefined;
      connectionEpoch += 1;
      connectionAbortController?.abort();
      connectionAbortController = undefined;
      publish({
        addingAccount: false,
        discovery: undefined,
        connectPayload: undefined,
        connectionRetryHost: undefined,
        connectionError: undefined,
        roundtripVerified: false,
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
  let timeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    operation,
    new Promise<void>((resolve) => {
      timeout = setTimeout(resolve, timeoutMs);
    }),
  ]);
  if (timeout !== undefined) clearTimeout(timeout);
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
  };
}

function shouldLockRestoredSession(
  options: CreateMobileClientControllerOptions,
  session: MobileSession,
): boolean {
  const mode = sessionUnlockMode(options);
  if (mode === "off") return false;
  if (
    mode === "if-available" &&
    (!options.nativeBridge.capabilities.biometricAuth ||
      !options.nativeBridge.authenticateBiometric)
  ) {
    return false;
  }
  return Boolean(session.accessToken);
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
