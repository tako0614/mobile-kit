import { expect, test } from "bun:test";
import {
  createMobileClientController,
  createTakosumiAppHandoffUrl,
  createTakosumiAppInstallScheme,
  mobileSessionStorageKey,
  parseTakosumiAppInstallScheme,
  parseTakosumiInstallHandoffUrl,
  type FetchLike,
  type MobileProductAdapter,
  type NativeBridge,
} from "../../src/index.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const adapter: MobileProductAdapter = {
  product: "takos",
  appName: "Takos",
  hostNoun: "Takos host",
  hostCenterLabel: "Host Takos",
  hostCenterUrl: "https://app.takosumi.com/install",
  hostCenterSource: {
    git: "https://github.com/acme/takos.git",
    path: "deploy/opentofu",
  },
  allowedConnectCallbackOrigins: ["https://links.takos.example"],
  urlPlaceholder: "https://workspace.example.com",
  primaryActionLabel: "Connect",
  accentColor: "#166534",
  mobileScheme: "takos",
  oidcScopes: ["openid", "profile", "offline_access"],
  allowRouteCodeParameter: true,
};

function fixtureFetch(options: {
  readonly discoveryStatus?: (origin: string) => number;
  readonly onDiscovery?: (origin: string) => Promise<void> | void;
  readonly oidcDiscoveryStatus?: (origin: string) => number;
  readonly onOidcDiscovery?: (origin: string) => Promise<void> | void;
  readonly tokenStatus?: (origin: string) => number;
  readonly onToken?: (origin: string) => Promise<void> | void;
} = {}): FetchLike {
  return async (input, init) => {
    const url = new URL(String(input));
    const origin = url.origin;
    if (url.pathname === "/.well-known/takosumi") {
      await options.onDiscovery?.(origin);
      const status = options.discoveryStatus?.(origin) ?? 200;
      if (status !== 200) return new Response(null, { status });
      return Response.json({ issuer: origin });
    }
    if (url.pathname === "/.well-known/takos") {
      const status = options.discoveryStatus?.(origin) ?? 200;
      if (status !== 200) return new Response(null, { status });
      return Response.json({
        product: "takos",
        issuer: origin,
        oidcClientId: "takos-mobile",
      });
    }
    if (url.pathname === "/.well-known/openid-configuration") {
      await options.onOidcDiscovery?.(origin);
      const status = options.oidcDiscoveryStatus?.(origin) ?? 200;
      if (status !== 200) return new Response(null, { status });
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
      });
    }
    if (url.pathname === "/oauth/token" && init?.method === "POST") {
      await options.onToken?.(origin);
      const status = options.tokenStatus?.(origin) ?? 200;
      if (status !== 200) return new Response(null, { status });
      return Response.json({
        access_token: "access-1",
        refresh_token: "refresh-1",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    return new Response("", { status: 404 });
  };
}

function createSerializedStorageBridge(
  storageMap: Map<string, string>,
  secureMap: Map<string, string>,
  options: {
    readonly launchPayload?: string;
    readonly failStorageSet?: boolean;
    readonly failStorageDelete?: (key: string) => boolean;
    readonly onStorageSet?: (key: string, value: string) => Promise<void> | void;
    readonly onOpenSystemUrl?: (url: string) => Promise<void>;
    readonly onGetLaunchPayload?: () => Promise<void> | void;
    readonly onListenerRegistered?: () => void;
    readonly biometricAuth?: boolean;
    readonly biometricResult?: boolean;
  } = {},
) {
  const systemOpened: string[] = [];
  const externalOpened: string[] = [];
  const handlers = new Set<(payload: string) => void>();
  const bridge: NativeBridge & {
    readonly systemOpened: string[];
    readonly externalOpened: string[];
    readonly emitLaunch: (payload: string) => void;
    readonly listenerCount: () => number;
  } = {
    systemOpened,
    externalOpened,
    emitLaunch(payload) {
      for (const handler of handlers) handler(payload);
    },
    listenerCount() {
      return handlers.size;
    },
    capabilities: {
      launchPayload: true,
      launchPayloadEvents: true,
      externalBrowser: true,
      inAppBrowser: false,
      qrScanner: false,
      localNotifications: false,
      pushNotifications: false,
      biometricAuth: Boolean(options.biometricAuth),
      callIntent: false,
      clipboardText: false,
      secureStorage: true,
      persistentStorage: true,
    },
    storage: {
      kind: "device-persistent",
      async get(key) {
        return storageMap.get(key);
      },
      async set(key, value) {
        await options.onStorageSet?.(key, value);
        if (options.failStorageSet) {
          throw new Error("device storage unavailable");
        }
        storageMap.set(key, value);
      },
      async delete(key) {
        if (options.failStorageDelete?.(key)) {
          throw new Error(`storage delete failed for ${key}`);
        }
        storageMap.delete(key);
      },
    },
    secureStore: {
      kind: "secure",
      async get(key) {
        return secureMap.get(key);
      },
      async set(key, value) {
        secureMap.set(key, value);
      },
      async delete(key) {
        secureMap.delete(key);
      },
    },
    async getLaunchPayload() {
      await options.onGetLaunchPayload?.();
      return options.launchPayload;
    },
    async onLaunchPayload(handler) {
      handlers.add(handler);
      options.onListenerRegistered?.();
      return () => {
        handlers.delete(handler);
      };
    },
    async openExternalUrl(url) {
      externalOpened.push(url);
    },
    async openSystemUrl(url) {
      systemOpened.push(url);
      await options.onOpenSystemUrl?.(url);
    },
    authenticateBiometric: options.biometricAuth
      ? async () => options.biometricResult ?? true
      : undefined,
  };
  return bridge;
}

test("M-08 / P1-02 / #18: HTTPS /connect Universal Link callback verifies nonce, preserves runId/capsuleId, and fails closed without allowlist or loopback opt-in", async () => {
  const storage = new Map<string, string>();
  const secure = new Map<string, string>();
  const nowMs = 1_700_000_000_000;

  const firstBridge = createSerializedStorageBridge(storage, secure);
  const firstController = createMobileClientController({
    adapter,
    nativeBridge: firstBridge,
    fetch: fixtureFetch(),
    now: () => nowMs,
  });
  await firstController.openHostCenter();
  const nonce = new URL(firstBridge.systemOpened[0]!).searchParams.get(
    "handoff_nonce",
  )!;
  const persisted = JSON.parse(
    storage.get("takos.mobile.handoff_nonce.takos")!,
  );
  expect(persisted).toMatchObject({
    version: 1,
    nonce,
    product: "takos",
    hostCenterOrigin: "https://app.takosumi.com",
    addingAccount: false,
  });

  const callbackUrl = `https://links.takos.example/connect?host_url=${encodeURIComponent("https://notes.example")}&product=takos&run_id=run_12&capsule_id=cap_34&setup_ticket=tk_1&handoff_nonce=${nonce}`;
  const coldBridge = createSerializedStorageBridge(storage, secure, {
    launchPayload: callbackUrl,
  });
  const coldController = createMobileClientController({
    adapter,
    nativeBridge: coldBridge,
    fetch: fixtureFetch(),
    now: () => nowMs + 60_000,
  });
  await coldController.start();

  expect(coldController.getState().discovery?.hostUrl).toBe(
    "https://notes.example",
  );
  expect(coldController.getState().roundtripVerified).toBe(true);
  expect(coldController.getState().connectPayload?.setupTicket).toBe("tk_1");
  expect(coldController.getState().connectPayload?.runId).toBe("run_12");
  expect(coldController.getState().connectPayload?.capsuleId).toBe("cap_34");
  expect(coldController.getState().session).toBeUndefined();

  // Unallowlisted HTTPS /connect origin fails closed and never falls through to route parsing.
  await coldController.handleLaunchPayload(
    `https://attacker.example/connect?host_url=${encodeURIComponent("https://notes.example")}&product=takos`,
  );
  expect(coldController.getState().discovery).toBeUndefined();
  expect(coldController.getState().pendingRoute).toBeUndefined();
  expect(coldController.getState().connectionError).toContain("not allowed");

  // Loopback http:// callback host_url fails closed unless allowLoopbackConnectCallback is explicitly enabled.
  await coldController.handleLaunchPayload(
    `takos://connect?host_url=${encodeURIComponent("http://127.0.0.1:8787")}&product=takos`,
  );
  expect(coldController.getState().discovery).toBeUndefined();
  expect(coldController.getState().connectionError).toContain("https");
  coldController.stop();

  // Without any configured allowedConnectCallbackOrigins, HTTPS /connect also fails closed.
  const noOriginsAdapter: MobileProductAdapter = {
    ...adapter,
    allowedConnectCallbackOrigins: undefined,
  };
  const noOriginsController = createMobileClientController({
    adapter: noOriginsAdapter,
    nativeBridge: createSerializedStorageBridge(new Map(), new Map()),
    fetch: fixtureFetch(),
  });
  await noOriginsController.handleLaunchPayload(
    `https://links.takos.example/connect?host_url=${encodeURIComponent("https://notes.example")}&product=takos&run_id=run_99`,
  );
  expect(noOriginsController.getState().discovery).toBeUndefined();
  expect(noOriginsController.getState().connectionError).toContain(
    "not allowed",
  );
});

test("P2-07: opted-in HTTPS invite route carrying ?code= is dispatched as a route, not hijacked as OIDC", async () => {
  const storage = new Map<string, string>();
  const secure = new Map<string, string>();
  const openedRoutes: string[] = [];
  secure.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://notes.example",
      product: "takos",
      accessToken: "token-1",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );
  const bridge = createSerializedStorageBridge(storage, secure);
  const controller = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: fixtureFetch(),
    openHostRoute: async ({ url }) => {
      openedRoutes.push(url);
    },
  });
  await controller.start();
  await controller.handleLaunchPayload(
    "https://notes.example/join?code=invite123",
  );
  expect(openedRoutes).toEqual(["https://notes.example/join?code=invite123"]);
  controller.stop();
});

test("#7 & #8: cold launch reads and dispatches connect callback immediately while OIDC refresh and loadHome are genuinely pending, deduplicating registered live delivery to 1 discovery", async () => {
  const storage = new Map<string, string>();
  const secure = new Map<string, string>();
  const nowMs = 1_700_000_000_000;

  const firstBridge = createSerializedStorageBridge(storage, secure);
  const firstController = createMobileClientController({
    adapter,
    nativeBridge: firstBridge,
    fetch: fixtureFetch(),
    now: () => nowMs,
  });
  await firstController.openHostCenter();
  const nonce = new URL(firstBridge.systemOpened[0]!).searchParams.get(
    "handoff_nonce",
  )!;
  secure.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://existing.example",
      product: "takos",
      oidcIssuer: "https://existing.example",
      oidcClientId: "takos-mobile",
      accessToken: "stale",
      refreshToken: "refresh-stale",
      tokenType: "Bearer",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:05:00.000Z",
    }),
  );

  const listenerRegistered = deferred();
  const launchReadGate = deferred();
  const oidcRefreshStarted = deferred();
  const releaseOidcRefresh = deferred();
  const homeStarted = deferred();
  const releaseHome = deferred();
  let newHostDiscoveries = 0;
  let getLaunchCalls = 0;

  const callbackUrl = `takos://connect?host_url=${encodeURIComponent("https://new-host.example")}&product=takos&handoff_nonce=${nonce}`;
  const coldBridge = createSerializedStorageBridge(storage, secure, {
    launchPayload: callbackUrl,
    onListenerRegistered: () => listenerRegistered.resolve(),
    onGetLaunchPayload: () => {
      getLaunchCalls += 1;
      launchReadGate.resolve();
    },
  });

  const coldController = createMobileClientController({
    adapter,
    nativeBridge: coldBridge,
    fetch: fixtureFetch({
      onOidcDiscovery: async () => {
        oidcRefreshStarted.resolve();
        await releaseOidcRefresh.promise;
      },
      onDiscovery: (origin) => {
        if (origin === "https://new-host.example") newHostDiscoveries += 1;
      },
    }),
    loadHome: async () => {
      homeStarted.resolve();
      await releaseHome.promise;
      return { loaded: true };
    },
    now: () => nowMs + 10_000,
  });

  const starting = coldController.start();
  await listenerRegistered.promise;
  expect(coldBridge.listenerCount()).toBe(1);
  await oidcRefreshStarted.promise;

  // While OIDC refresh is still blocked, getLaunchPayload MUST already run and
  // emitting a duplicate live callback MUST be deduplicated cleanly!
  await launchReadGate.promise;
  expect(getLaunchCalls).toBe(1);
  coldBridge.emitLaunch(callbackUrl);

  // Wait until the connect callback completes discovery BEFORE releasing refresh/home.
  for (let i = 0; i < 20 && !coldController.getState().discovery; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(coldController.getState().discovery?.hostUrl).toBe(
    "https://new-host.example",
  );
  expect(coldController.getState().roundtripVerified).toBe(true);
  expect(newHostDiscoveries).toBe(1);

  // Now let the background OIDC refresh + loadHome finish; they must NOT wipe discovery!
  releaseOidcRefresh.resolve();
  await homeStarted.promise;
  releaseHome.resolve();
  await starting;

  expect(newHostDiscoveries).toBe(1);
  expect(coldController.getState().discovery?.hostUrl).toBe(
    "https://new-host.example",
  );
  expect(coldController.getState().roundtripVerified).toBe(true);
  expect(coldController.getState().session?.hostUrl).toBe(
    "https://existing.example",
  );
  coldController.stop();
});

test("#8: startup opens an initial route exactly once even with slow home loading and a duplicate live delivery", async () => {
  const storage = new Map<string, string>();
  const secure = new Map<string, string>();
  secure.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://notes.example",
      product: "takos",
      accessToken: "token-1",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );
  const routeUrl = "takos://open?path=%2Fnotes%2F42";
  const openStarted = deferred();
  const releaseOpen = deferred();
  const releaseHome = deferred();
  let openCount = 0;
  const bridge = createSerializedStorageBridge(storage, secure, {
    launchPayload: routeUrl,
  });
  const controller = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: fixtureFetch(),
    loadHome: async () => {
      await releaseHome.promise;
      return { ok: true };
    },
    openHostRoute: async () => {
      openCount += 1;
      openStarted.resolve();
      await releaseOpen.promise;
    },
  });

  const starting = controller.start();
  await openStarted.promise;
  // Duplicate live delivery while openHostRoute is running AND home loading completes.
  bridge.emitLaunch(routeUrl);
  releaseHome.resolve();
  await new Promise((r) => setTimeout(r, 10));
  releaseOpen.resolve();
  await starting;

  expect(openCount).toBe(1);
  expect(controller.getState().pendingRoute).toBeUndefined();
  controller.stop();
});

test("#9: biometric unlock preserves same-host addingAccount, discovery, and roundtripVerified from a cold return", async () => {
  const storage = new Map<string, string>();
  const secure = new Map<string, string>();
  const nowMs = 1_700_000_000_000;

  secure.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://same.example",
      product: "takos",
      accessToken: "token-a",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );

  // Process 1: user taps Add account -> opens Takosumi.
  const bridge1 = createSerializedStorageBridge(storage, secure);
  const controller1 = createMobileClientController({
    adapter,
    nativeBridge: bridge1,
    fetch: fixtureFetch(),
    now: () => nowMs,
  });
  await controller1.start();
  controller1.addAccount();
  await controller1.openHostCenter();
  const nonce = new URL(bridge1.systemOpened[0]!).searchParams.get(
    "handoff_nonce",
  )!;
  controller1.stop();

  // Process 2: cold restart with biometric lock required + callback targeting same.example.
  const callbackUrl = `takos://connect?host_url=${encodeURIComponent("https://same.example")}&product=takos&handoff_nonce=${nonce}`;
  const bridge2 = createSerializedStorageBridge(storage, secure, {
    launchPayload: callbackUrl,
    biometricAuth: true,
    biometricResult: true,
  });
  const controller2 = createMobileClientController({
    adapter,
    nativeBridge: bridge2,
    fetch: fixtureFetch(),
    sessionUnlock: { restoreMode: "required" },
    now: () => nowMs + 15_000,
  });
  await controller2.start();
  expect(controller2.getState().lockedSession?.hostUrl).toBe(
    "https://same.example",
  );
  expect(controller2.getState().addingAccount).toBe(true);
  expect(controller2.getState().discovery?.hostUrl).toBe(
    "https://same.example",
  );
  expect(controller2.getState().roundtripVerified).toBe(true);

  await controller2.unlockSession();
  expect(controller2.getState().session?.hostUrl).toBe("https://same.example");
  expect(controller2.getState().addingAccount).toBe(true);
  expect(controller2.getState().discovery?.hostUrl).toBe(
    "https://same.example",
  );
  expect(controller2.getState().roundtripVerified).toBe(true);
  controller2.stop();
});

test("#10 & #17: retry persistence is serialized, durable mid-retry, preserves original expiry, and is never inherited by an unrelated callback", async () => {
  const storage = new Map<string, string>();
  const secure = new Map<string, string>();
  let currentNow = 1_700_000_000_000;

  secure.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://same.example",
      product: "takos",
      accessToken: "token-a",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );

  const bridge1 = createSerializedStorageBridge(storage, secure);
  const controller1 = createMobileClientController({
    adapter,
    nativeBridge: bridge1,
    fetch: fixtureFetch(),
    now: () => currentNow,
  });
  await controller1.start();
  controller1.addAccount();
  await controller1.openHostCenter();
  const nonce = new URL(bridge1.systemOpened[0]!).searchParams.get(
    "handoff_nonce",
  )!;
  controller1.stop();

  // Process 2: cold return fails transiently with 503, saving retry record with original expiresAt.
  currentNow += 30_000;
  const callbackUrl = `takos://connect?host_url=${encodeURIComponent("https://same.example")}&product=takos&setup_ticket=tk_2&handoff_nonce=${nonce}`;
  const controller2 = createMobileClientController({
    adapter,
    nativeBridge: createSerializedStorageBridge(storage, secure, {
      launchPayload: callbackUrl,
    }),
    fetch: fixtureFetch({ discoveryStatus: () => 503 }),
    now: () => currentNow,
  });
  await controller2.start();
  const savedRetry1 = JSON.parse(
    storage.get("takos.mobile.handoff_retry.takos")!,
  ) as { expiresAt: number };
  expect(controller2.getState().connectionRetryHost).toBe(
    "https://same.example",
  );
  controller2.stop();

  // Process 3: start retry via connectKnownHost; while discovery is IN FLIGHT,
  // verify durable retry record is STILL in storage (survives OS process death mid-retry!)
  // and if it fails 503 again, expiresAt stays unchanged!
  currentNow += 120_000;
  const retryDiscoveryStarted = deferred();
  const releaseRetryDiscovery = deferred();
  const controller3 = createMobileClientController({
    adapter,
    nativeBridge: createSerializedStorageBridge(storage, secure),
    fetch: fixtureFetch({
      onDiscovery: async () => {
        retryDiscoveryStarted.resolve();
        await releaseRetryDiscovery.promise;
      },
      discoveryStatus: () => 503,
    }),
    now: () => currentNow,
  });
  await controller3.start();
  const retrying = controller3.connectKnownHost("https://same.example");
  await retryDiscoveryStarted.promise;
  expect(storage.get("takos.mobile.handoff_retry.takos")).toBeDefined();
  releaseRetryDiscovery.resolve();
  await retrying;
  const savedRetry2 = JSON.parse(
    storage.get("takos.mobile.handoff_retry.takos")!,
  ) as { expiresAt: number };
  expect(savedRetry2.expiresAt).toBe(savedRetry1.expiresAt);
  controller3.stop();

  // Process 4: an UNRELATED fresh callback for the same host (without nonce/ticket)
  // must NEVER inherit the previous retry's nonce or setup_ticket!
  currentNow += 10_000;
  const controller4 = createMobileClientController({
    adapter,
    nativeBridge: createSerializedStorageBridge(storage, secure),
    fetch: fixtureFetch(),
    now: () => currentNow,
  });
  await controller4.start();
  expect(controller4.getState().connectionRetryHost).toBe(
    "https://same.example",
  );
  controller4.addAccount();
  await controller4.handleLaunchPayload(
    `takos://connect?host_url=${encodeURIComponent("https://same.example")}&product=takos`,
  );
  expect(controller4.getState().discovery?.hostUrl).toBe(
    "https://same.example",
  );
  expect(controller4.getState().roundtripVerified).toBe(false);
  expect(controller4.getState().connectPayload?.setupTicket).toBeUndefined();
  expect(controller4.getState().connectPayload?.handoffNonce).toBeUndefined();
  controller4.stop();
});

test("#15 & #16: failed nonce deletion fails closed against replay, and concurrent openHostCenter only opens the persisted generation", async () => {
  const storage = new Map<string, string>();
  const secure = new Map<string, string>();
  const firstSaveStarted = deferred();
  const releaseFirstSave = deferred();
  let saveCalls = 0;

  const bridge = createSerializedStorageBridge(storage, secure, {
    failStorageDelete: (key) => key.startsWith("takos.mobile.handoff_nonce."),
    onStorageSet: async (key) => {
      if (key.startsWith("takos.mobile.handoff_nonce.")) {
        saveCalls += 1;
        if (saveCalls === 1) {
          firstSaveStarted.resolve();
          await releaseFirstSave.promise;
        }
      }
    },
  });
  const controller = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: fixtureFetch(),
  });

  // Two concurrent openHostCenter calls racing during storage write: only the latest opens!
  const p1 = controller.openHostCenter();
  await firstSaveStarted.promise;
  const p2 = controller.openHostCenter();
  releaseFirstSave.resolve();
  await Promise.all([p1, p2]);
  expect(bridge.systemOpened).toHaveLength(1);

  const persistedNonce = new URL(bridge.systemOpened[0]!).searchParams.get(
    "handoff_nonce",
  )!;
  // Because storage.delete throws, single-use consumption cannot be persisted -> fail closed!
  const callback = `takos://connect?host_url=${encodeURIComponent("https://host.example")}&product=takos&handoff_nonce=${persistedNonce}`;
  await controller.handleLaunchPayload(callback);
  expect(controller.getState().discovery?.hostUrl).toBe("https://host.example");
  expect(controller.getState().roundtripVerified).toBe(false);

  // Even a second attempt must stay unverified (in-memory consumed set + fail-closed).
  await controller.handleLaunchPayload(callback);
  expect(controller.getState().roundtripVerified).toBe(false);
});

test("P2-04: openHostCenter surfaces persistence failures before opening Host Center", async () => {
  const storage = new Map<string, string>();
  const secure = new Map<string, string>();
  const bridge = createSerializedStorageBridge(storage, secure, {
    failStorageSet: true,
  });
  const controller = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: fixtureFetch(),
  });
  await expect(controller.openHostCenter()).rejects.toThrow(
    "device storage unavailable",
  );
  expect(bridge.systemOpened).toEqual([]);
});

test("P2-05, P2-06 & #34: app-handoff normalizes supported install paths, rejects unsupported paths and noncanonical git URLs, strips unknown params, and bounds name/ref", () => {
  const built = createTakosumiAppHandoffUrl({
    baseUrl: "https://app.takosumi.com/install?lang=ja&utm_source=test",
    git: "https://github.com/acme/notes.git",
    ref: "main",
    path: "deploy/opentofu",
    name: "notes",
    product: "notes-app",
    returnUri: "notesapp://connect",
    handoffNonce: "nonce_0123456789ABCDEF",
  });
  expect(built).not.toContain("lang=ja");
  expect(built).not.toContain("utm_source");
  expect(parseTakosumiInstallHandoffUrl(built)).toBeDefined();

  // Legacy /new baseUrl normalizes to canonical /install so parsers always agree.
  const fromLegacyNew = createTakosumiAppHandoffUrl({
    baseUrl: "https://app.takosumi.com/new",
    git: "https://github.com/acme/notes.git",
  });
  expect(new URL(fromLegacyNew).pathname).toBe("/install");
  expect(parseTakosumiInstallHandoffUrl(fromLegacyNew)).toBeDefined();

  // Unsupported paths and noncanonical https:git URLs fail closed.
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "https://app.takosumi.com/evil",
      git: "https://github.com/acme/notes.git",
    }),
  ).toThrow("not supported");
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "https://app.takosumi.com/install",
      git: "https:github.com/acme/notes.git",
    }),
  ).toThrow("invalid");

  const packed = createTakosumiAppInstallScheme({
    source: "git::https://github.com/acme/notes.git//deploy/opentofu?ref=v1.2.3",
  });
  expect(parseTakosumiAppInstallScheme(packed)).toEqual({
    source: "git::https://github.com/acme/notes.git//deploy/opentofu?ref=v1.2.3",
  });

  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "https://app.takosumi.com/install",
      git: "acme/notes",
    }),
  ).toThrow("invalid");
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "https://app.takosumi.com/install",
      source: "notes",
    }),
  ).toThrow("invalid");
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "https://app.takosumi.com/install",
      source: "git::https://github.com/acme/notes.git//deploy/opentofu",
      path: "other/dir",
    }),
  ).toThrow("conflicts");
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "https://app.takosumi.com/install",
      git: "https://github.com/acme/notes.git",
      ref: "r".repeat(513),
    }),
  ).toThrow("too long");
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "https://app.takosumi.com/install",
      git: "https://github.com/acme/notes.git",
      name: "n".repeat(97),
    }),
  ).toThrow("too long");

  expect(
    parseTakosumiInstallHandoffUrl(
      "https://app.takosumi.com/install?git=acme%2Fnotes",
    ),
  ).toBeUndefined();
  expect(
    parseTakosumiInstallHandoffUrl(
      "https://app.takosumi.com/install?source=notes",
    ),
  ).toBeUndefined();
});

test("P2-08 & #20: earlier async route completion does not clear a newer pending route or publish across a session switch", async () => {
  const storage = new Map<string, string>();
  const secure = new Map<string, string>();
  secure.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://notes.example",
      product: "takos",
      accessToken: "token-1",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );
  const firstStarted = deferred();
  const releaseFirst = deferred();
  let openCalls = 0;
  const bridge = createSerializedStorageBridge(storage, secure);
  const controller = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: fixtureFetch(),
    openHostRoute: async () => {
      openCalls += 1;
      if (openCalls === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
    },
  });
  await controller.start();

  const first = controller.handleLaunchPayload("takos://open?path=%2Ffirst");
  await firstStarted.promise;
  // While first is still awaiting openHostRoute, a second route for a different host arrives.
  const second = controller.handleLaunchPayload(
    "takos://open?path=%2Fsecond&host_url=https%3A%2F%2Fother.example",
  );
  releaseFirst.resolve();
  await Promise.all([first, second]);

  expect(controller.getState().pendingRoute).toEqual({
    path: "/second",
    hostUrl: "https://other.example",
    product: undefined,
  });

  // Also test #20: signing out during an in-flight route prevents late status overwrite.
  const secure2 = new Map<string, string>();
  secure2.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://notes.example",
      product: "takos",
      accessToken: "token-1",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );
  const thirdStarted = deferred();
  const releaseThird = deferred();
  const controller2 = createMobileClientController({
    adapter,
    nativeBridge: createSerializedStorageBridge(new Map(), secure2),
    fetch: fixtureFetch(),
    openHostRoute: async () => {
      thirdStarted.resolve();
      await releaseThird.promise;
      throw new Error("late route failure");
    },
  });
  await controller2.start();
  const routeOp = controller2.handleLaunchPayload("takos://open?path=%2Fthird");
  await thirdStarted.promise;
  await controller2.signOut();
  releaseThird.resolve();
  await routeOp;
  expect(controller2.getState().pendingRoute).toBeUndefined();
  expect(controller2.getState().status).toBe("サインアウトしました。");

  // Round 3 P1-F: delayed failing route on A superseded by connect callback for B
  // must NOT open A's route on B after signing in to B.
  const secure3 = new Map<string, string>();
  secure3.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://a.example",
      product: "takos",
      accessToken: "token-a",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );
  const routeStarted = deferred();
  const rejectRoute = deferred();
  const openedAfterConnect: string[] = [];
  const controller3 = createMobileClientController({
    adapter,
    nativeBridge: createSerializedStorageBridge(new Map(), secure3),
    fetch: fixtureFetch(),
    openHostRoute: async ({ url }) => {
      if (openedAfterConnect.length === 0) {
        openedAfterConnect.push(url);
        routeStarted.resolve();
        await rejectRoute.promise;
        throw new Error("failed on A");
      }
      openedAfterConnect.push(url);
    },
  });
  await controller3.start();
  const oldRoute = controller3.handleLaunchPayload("takos://open?path=%2Fone");
  await routeStarted.promise;
  await controller3.handleLaunchPayload(
    `takos://connect?host_url=${encodeURIComponent("https://b.example")}&product=takos`,
  );
  rejectRoute.resolve();
  await oldRoute;
  expect(controller3.getState().pendingRoute).toBeUndefined();
  expect(openedAfterConnect).toEqual(["https://a.example/one"]);

  controller.stop();
  controller2.stop();
  controller3.stop();
});
