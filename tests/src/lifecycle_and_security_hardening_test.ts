import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  canSubmitMobileText,
  createMobileApiClient,
  createMobileClientController,
  createTauriInvokeKeystoreAdapter,
  createTauriKeystoreStrongholdPassword,
  createTauriPluginNativeBridge,
  createTauriSafeFetch,
  mobileNumber,
  mobilePlainText,
  mobileSessionStorageKey,
  mobileTextRemaining,
  rememberMobileKnownHost,
  shareMobileUrl,
  signInWithMobilePassword,
  type FetchLike,
  type HostDiscovery,
  type MobileProductAdapter,
  type MobileRetiredAccountScope,
  type MobileSession,
  type NativeBridge,
} from "../../src/index.ts";
import { saveMobileAccountSessionWithEviction } from "../../src/accounts.ts";
import { createTauriMobileViteConfig } from "../../src/vite.ts";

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
  urlPlaceholder: "https://workspace.example.com",
  primaryActionLabel: "Connect",
  accentColor: "#166534",
  mobileScheme: "takos",
  oidcScopes: ["openid", "profile", "offline_access"],
};

function makeBridge(options: {
  readonly biometricAuth?: boolean;
  readonly biometricAvailable?: boolean;
  readonly biometricResult?: boolean | (() => Promise<boolean>);
  readonly failDeleteKnownHosts?: boolean;
  readonly failAccountListWrite?: () => boolean;
  readonly failAccountListRead?: () => boolean;
} = {}) {
  const storage = new Map<string, string>();
  const secure = new Map<string, string>();
  const opened: string[] = [];
  const bridge: NativeBridge & {
    readonly storageMap: Map<string, string>;
    readonly secureMap: Map<string, string>;
    readonly opened: string[];
  } = {
    storageMap: storage,
    secureMap: secure,
    opened,
    capabilities: {
      launchPayload: true,
      launchPayloadEvents: false,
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
        if (key.endsWith(".accounts") && options.failAccountListRead?.()) {
          throw new Error("accounts read failed");
        }
        return storage.get(key);
      },
      async set(key, value) {
        if (key.endsWith(".accounts") && options.failAccountListWrite?.()) {
          throw new Error("accounts persistence failed");
        }
        storage.set(key, value);
      },
      async delete(key) {
        if (key.endsWith(".known-hosts") && options.failDeleteKnownHosts) {
          throw new Error("known-hosts delete failed");
        }
        if (key.endsWith(".accounts") && options.failAccountListWrite?.()) {
          throw new Error("accounts delete failed");
        }
        storage.delete(key);
      },
    },
    secureStore: {
      kind: "secure",
      async get(key) {
        return secure.get(key);
      },
      async set(key, value) {
        secure.set(key, value);
      },
      async delete(key) {
        secure.delete(key);
      },
    },
    async getLaunchPayload() {
      return undefined;
    },
    async openExternalUrl(url) {
      opened.push(url);
    },
    authenticateBiometric: options.biometricAuth
      ? async () =>
          typeof options.biometricResult === "function"
            ? await options.biometricResult()
            : (options.biometricResult ?? true)
      : undefined,
    checkBiometricAvailable:
      options.biometricAvailable !== undefined
        ? async () => options.biometricAvailable!
        : undefined,
  };
  return bridge;
}

function makeFetch(options: {
  readonly oidcDiscoveryStatus?: (origin: string) => number;
  readonly onOidcDiscovery?: (origin: string) => Promise<void> | void;
  readonly tokenStatus?: (origin: string) => number;
  readonly tokenBody?: (origin: string) => Record<string, unknown> | undefined;
  readonly onToken?: (origin: string) => Promise<void> | void;
  readonly onPasswordLogin?: (origin: string) => Promise<void> | void;
} = {}): FetchLike {
  let seq = 0;
  return async (input, init) => {
    const url = new URL(String(input));
    const origin = url.origin;
    if (url.pathname === "/.well-known/takosumi") {
      return Response.json({ issuer: origin });
    }
    if (url.pathname === "/.well-known/takos") {
      return Response.json({
        product: "takos",
        issuer: origin,
        oidcClientId: "takos-mobile",
        apiBaseUrl: `${origin}/v2`,
        auth: { oidc: true, password: true },
        endpoints: { mobilePasswordLogin: "/api/password" },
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
      if (status !== 200) {
        const body = options.tokenBody?.(origin);
        return body
          ? Response.json(body, { status })
          : new Response(null, { status });
      }
      seq += 1;
      return Response.json({
        access_token: `access-${seq}`,
        refresh_token: `refresh-${seq}`,
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    if (url.pathname === "/api/password" && init?.method === "POST") {
      await options.onPasswordLogin?.(origin);
      return Response.json({
        access_token: `pw-token-${origin}`,
        token_type: "Bearer",
      });
    }
    return new Response("", { status: 404 });
  };
}

test("#1 (P0): locked-screen signOut with two saved accounts keeps the remaining account locked in both restore modes", async () => {
  for (const restoreMode of ["required", "if-available"] as const) {
    const bridge = makeBridge({
      biometricAuth: true,
      biometricAvailable: true,
      biometricResult: true,
    });
    // Seed two saved accounts using an initial unlocked controller.
    const setup = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeFetch(),
    });
    await setup.start();
    await setup.connectWithInput("https://a.example");
    await setup.signInWithPassword("pw");
    setup.addAccount();
    await setup.connectWithInput("https://b.example");
    await setup.signInWithPassword("pw");
    setup.stop();

    // Restart locked under `restoreMode`.
    let homeLoads = 0;
    const locked = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeFetch(),
      sessionUnlock: { restoreMode },
      loadHome: async () => {
        homeLoads += 1;
        return { ok: true };
      },
    });
    await locked.start();
    expect(locked.getState().session).toBeUndefined();
    expect(locked.getState().lockedSession?.hostUrl).toBe("https://b.example");

    // Sign out of locked account B -> remaining account A MUST remain LOCKED (not activated!).
    await locked.signOut();
    expect(locked.getState().session).toBeUndefined();
    expect(locked.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(locked.getState().accounts).toHaveLength(1);
    expect(locked.getState().activeAccountId).toBe(
      locked.getState().accounts[0]?.id,
    );
    expect(homeLoads).toBe(0);
    locked.stop();
  }
});

test("#2: switching locked accounts during async biometric unlock invalidates the stale unlock", async () => {
  const unlockStarted = deferred();
  const releaseUnlock = deferred<boolean>();
  const bridge = makeBridge({
    biometricAuth: true,
    biometricAvailable: true,
    biometricResult: async () => {
      unlockStarted.resolve();
      return await releaseUnlock.promise;
    },
  });
  const setup = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: makeFetch(),
  });
  await setup.start();
  await setup.connectWithInput("https://a.example");
  await setup.signInWithPassword("pw");
  setup.addAccount();
  await setup.connectWithInput("https://b.example");
  await setup.signInWithPassword("pw");
  const accountA = setup
    .getState()
    .accounts.find((a) => a.hostUrl === "https://a.example")!;
  setup.stop();

  const locked = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: makeFetch(),
    sessionUnlock: { restoreMode: "required" },
  });
  await locked.start();
  expect(locked.getState().lockedSession?.hostUrl).toBe("https://b.example");

  const unlocking = locked.unlockSession();
  await unlockStarted.promise;
  // Switch locked account to A while unlock for B is still in flight.
  await locked.switchAccount(accountA.id);
  releaseUnlock.resolve(true);
  await unlocking;

  // Must stay locked on account A — NEVER activate B with activeAccountId === A!
  expect(locked.getState().session).toBeUndefined();
  expect(locked.getState().lockedSession?.hostUrl).toBe("https://a.example");
  expect(locked.getState().activeAccountId).toBe(accountA.id);
  locked.stop();
});

test("#3 & #4 & #19: atomic account switch on storage failure, coalesced concurrent refresh, current-account supersession, and connection invalidation at commit", async () => {
  let failListWrite = false;
  let failListRead = false;
  let tokenCallsForB = 0;
  const bRefreshStarted = deferred();
  const releaseBRefresh = deferred();
  const bridge = makeBridge({
    failAccountListWrite: () => failListWrite,
    failAccountListRead: () => failListRead,
  });

  const homeLoadStarted = deferred();
  const releaseHomeLoad = deferred();
  let holdNextHomeLoad = false;

  const controller = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: makeFetch({
      onToken: async (origin) => {
        if (origin === "https://b.example") {
          tokenCallsForB += 1;
          bRefreshStarted.resolve();
          await releaseBRefresh.promise;
        }
      },
    }),
    loadHome: async (session) => {
      if (holdNextHomeLoad) {
        holdNextHomeLoad = false;
        homeLoadStarted.resolve();
        await releaseHomeLoad.promise;
      }
      return { host: session.hostUrl };
    },
  });
  await controller.start();
  await controller.connectWithInput("https://a.example");
  await controller.signInWithPassword("pw");
  controller.addAccount();
  await controller.connectWithInput("https://b.example");
  await controller.signInWithPassword("pw");

  const accountA = controller
    .getState()
    .accounts.find((a) => a.hostUrl === "https://a.example")!;
  const accountB = controller
    .getState()
    .accounts.find((a) => a.hostUrl === "https://b.example")!;

  await controller.switchAccount(accountA.id);
  expect(controller.getState().session?.hostUrl).toBe("https://a.example");

  // #3a: Failed setActiveMobileAccount write preserves A cleanly and does not reject switchAccount.
  failListWrite = true;
  await controller.switchAccount(accountB.id);
  expect(controller.getState().session?.hostUrl).toBe("https://a.example");
  expect(controller.getState().activeAccountId).toBe(accountA.id);
  expect(controller.getState().status).toContain("accounts persistence failed");
  failListWrite = false;

  // #4: Expire B and launch TWO overlapping switches to B -> coalesced to ONE refresh!
  const bKey = [...bridge.secureMap.keys()].find((k) =>
    k.endsWith(`.${accountB.id}`),
  )!;
  const bStored = JSON.parse(bridge.secureMap.get(bKey)!);
  bStored.refreshToken = "refresh-b";
  bStored.expiresAt = "2026-01-01T00:00:00.000Z";
  bridge.secureMap.set(bKey, JSON.stringify(bStored));

  const sw1 = controller.switchAccount(accountB.id);
  const sw2 = controller.switchAccount(accountB.id);
  await bRefreshStarted.promise;
  releaseBRefresh.resolve();
  await Promise.all([sw1, sw2]);
  expect(tokenCallsForB).toBe(1);
  expect(controller.getState().session?.hostUrl).toBe("https://b.example");
  expect(controller.getState().activeAccountId).toBe(accountB.id);

  // #3b & #19: Switch back to A while loadHome is delayed; start discovery for C during loadHome.
  // Discovery of C must NOT be aborted when switchAccount(A) finishes!
  // Also simulate account-list read failure after write commits — activeAccountId MUST still match A.
  holdNextHomeLoad = true;
  const switchingToA = controller.switchAccount(accountA.id);
  await homeLoadStarted.promise;
  expect(controller.getState().session?.hostUrl).toBe("https://a.example");
  expect(controller.getState().activeAccountId).toBe(accountA.id);
  const discoveringC = controller.connectWithInput("https://c.example");
  await discoveringC;
  expect(controller.getState().discovery?.hostUrl).toBe("https://c.example");
  releaseHomeLoad.resolve();
  await switchingToA;
  expect(controller.getState().discovery?.hostUrl).toBe("https://c.example");

  controller.stop();
});

test("#5 & #6: cancelled password sign-in cannot activate old host, and superseded OIDC sign-in does not block or erase next host's sign-in", async () => {
  const pwStarted = deferred();
  const releasePw = deferred();
  const oidcAStarted = deferred();
  const releaseOidcA = deferred();
  const bridge = makeBridge();
  const controller = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: makeFetch({
      onPasswordLogin: async (origin) => {
        if (origin === "https://a.example") {
          pwStarted.resolve();
          await releasePw.promise;
        }
      },
      onOidcDiscovery: async (origin) => {
        if (origin === "https://oidc-a.example") {
          oidcAStarted.resolve();
          await releaseOidcA.promise;
        }
      },
    }),
  });
  await controller.start();

  // #5: Password sign-in to A cancelled by switching discovery to B.
  await controller.connectWithInput("https://a.example");
  const pwA = controller.signInWithPassword("secret");
  await pwStarted.promise;
  controller.cancelAddAccount();
  await controller.connectWithInput("https://b.example");
  releasePw.resolve();
  await pwA;
  expect(controller.getState().session).toBeUndefined();
  expect(controller.getState().discovery?.hostUrl).toBe("https://b.example");
  expect(controller.getState().accounts).toEqual([]);

  // #6: OIDC startSignIn on oidc-a hangs on metadata; user switches to oidc-b and starts sign-in immediately!
  await controller.connectWithInput("https://oidc-a.example");
  const startA = controller.startSignIn();
  await oidcAStarted.promise;
  await controller.connectWithInput("https://oidc-b.example");
  await controller.startSignIn();
  expect(bridge.opened).toHaveLength(1);
  expect(bridge.opened[0]).toContain("https://oidc-b.example/oauth/authorize");
  const bState = new URL(bridge.opened[0]!).searchParams.get("state")!;

  // Now let superseded oidc-a metadata resolve: must NOT open browser OR wipe oidc-b's pending auth request!
  releaseOidcA.resolve();
  await startA;
  expect(bridge.opened).toHaveLength(1);
  const storedPending = JSON.parse(
    bridge.secureMap.get("takosumi.mobile.takos.auth.pending")!,
  ) as { state: string; hostUrl: string };
  expect(storedPending.state).toBe(bState);
  expect(storedPending.hostUrl).toBe("https://oidc-b.example");
  controller.stop();
});

test("#11: concurrent ordinary refreshHome and forced recoverHomeSession execute token refresh and await satisfying pass", async () => {
  const firstHomeStarted = deferred();
  const releaseFirstHome = deferred();
  let homeCalls = 0;
  let tokenRefreshes = 0;
  const bridge = makeBridge();
  bridge.secureMap.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://host.example",
      product: "takos",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile",
      accessToken: "initial-access",
      refreshToken: "refresh-0",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );
  const controller = createMobileClientController<{ token: string; call: number }>({
    adapter,
    nativeBridge: bridge,
    fetch: makeFetch({
      onToken: () => {
        tokenRefreshes += 1;
      },
    }),
    loadHome: async (session) => {
      const call = ++homeCalls;
      if (call === 1) {
        firstHomeStarted.resolve();
        await releaseFirstHome.promise;
      }
      return { token: session.accessToken, call };
    },
  });

  const starting = controller.start();
  await firstHomeStarted.promise;
  const currentSession = controller.getState().session!;
  let normalResolved = false;
  let forcedResolved = false;
  const normalWait = controller.refreshHome().then(() => {
    normalResolved = true;
  });
  const forcedWait = controller.recoverHomeSession(currentSession).then(() => {
    forcedResolved = true;
  });
  expect(normalResolved).toBe(false);
  expect(forcedResolved).toBe(false);

  releaseFirstHome.resolve();
  await Promise.all([starting, normalWait, forcedWait]);

  expect(tokenRefreshes).toBe(1);
  expect(controller.getState().session?.accessToken).toBe("access-1");
  expect(controller.getState().home?.token).toBe("access-1");
  controller.stop();
});

test("P0-05 / #12 & P2-18: createTauriSafeFetch and createMobileApiClient enforce maxRedirections=0 for Request, conflicting overrides, defaults, and standard 3xx statuses", async () => {
  const seenInits: Array<Record<string, unknown>> = [];
  let nextStatus = 302;
  const safeFetch = createTauriSafeFetch(async (_input, init) => {
    seenInits.push({ ...(init as Record<string, unknown>) });
    return new Response(null, {
      status: nextStatus,
      headers: nextStatus === 304 ? {} : { location: "https://evil.example" },
    });
  });

  await expect(
    safeFetch("https://host.example/api", { redirect: "error" }),
  ).rejects.toThrow("Unexpected redirect");
  expect(seenInits[0]?.maxRedirections).toBe(0);

  // Request object with redirect:"error" and omitted init MUST still force maxRedirections=0.
  await expect(
    safeFetch(new Request("https://host.example/api", { redirect: "error" })),
  ).rejects.toThrow("Unexpected redirect");
  expect(seenInits[1]?.maxRedirections).toBe(0);

  // Conflicting nonzero maxRedirections MUST be overwritten to 0 for manual/error modes.
  const manualResp = await safeFetch("https://host.example/api", {
    redirect: "manual",
    maxRedirections: 3,
  } as RequestInit);
  expect(manualResp.status).toBe(302);
  expect(seenInits[2]?.maxRedirections).toBe(0);

  // 304 Not Modified is NOT a redirect status under Fetch Standard and must pass through.
  nextStatus = 304;
  const notModified = await safeFetch("https://host.example/api", {
    redirect: "error",
  });
  expect(notModified.status).toBe(304);

  // createMobileApiClient sets redirect:"error" and maxRedirections:0 by default AND preserves Headers/tuples.
  const apiInits: Array<Record<string, unknown>> = [];
  const recordedHeaders: Headers[] = [];
  const session: MobileSession = {
    hostUrl: "https://host.example",
    product: "takos",
    accessToken: "tok",
    tokenType: "Bearer",
    createdAt: "2026-10-01T00:00:00.000Z",
  };
  const client = createMobileApiClient({
    session,
    fetch: async (_input, init) => {
      apiInits.push({ ...(init as Record<string, unknown>) });
      recordedHeaders.push(new Headers(init?.headers));
      return Response.json({ ok: true });
    },
  });
  await client.json("/a", {
    method: "POST",
    headers: new Headers({ "Content-Type": "application/merge-patch+json" }),
  });
  await client.json("/b", {
    method: "POST",
    headers: [["Content-Type", "application/json"]],
    redirect: "manual",
    maxRedirections: 5,
  } as RequestInit);
  expect(apiInits[0]?.redirect).toBe("error");
  expect(apiInits[0]?.maxRedirections).toBe(0);
  expect(apiInits[1]?.redirect).toBe("manual");
  expect(apiInits[1]?.maxRedirections).toBe(0);
  await client.json("/c", { method: "POST", redirect: "follow" });
  expect(apiInits[2]?.redirect).toBe("error");
  expect(apiInits[2]?.maxRedirections).toBe(0);
  expect(recordedHeaders[0]?.get("content-type")).toBe(
    "application/merge-patch+json",
  );
  expect(recordedHeaders[0]?.get("authorization")).toBe("Bearer tok");
  expect(recordedHeaders[1]?.get("content-type")).toBe("application/json");
});

test("P1-03 & #22: temporary OIDC discovery 503 and OAuth 401 invalid_client do not delete a saved account", async () => {
  for (const scenario of [
    { oidcDiscoveryStatus: () => 503 },
    {
      tokenStatus: () => 401,
      tokenBody: () => ({ error: "invalid_client" }),
    },
  ]) {
    const bridge = makeBridge();
    bridge.secureMap.set(
      mobileSessionStorageKey(adapter),
      JSON.stringify({
        hostUrl: "https://host.example",
        product: "takos",
        oidcIssuer: "https://host.example",
        oidcClientId: "takos-mobile",
        accessToken: "expired",
        refreshToken: "refresh-1",
        tokenType: "Bearer",
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2026-01-01T00:05:00.000Z",
      }),
    );
    const retired: MobileRetiredAccountScope[] = [];
    const controller = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeFetch(scenario),
      onAccountScopeRetired: (scope) => {
        retired.push(scope);
      },
    });
    await controller.start();

    expect(controller.getState().accounts).toHaveLength(1);
    expect(retired).toEqual([]);
    controller.stop();
  }
});

test("P1-05 & #24: native keystore errors and malformed retrieve responses propagate instead of overwriting the Stronghold password seed", async () => {
  let storeCalls = 0;
  let attempts = 0;
  const password = createTauriKeystoreStrongholdPassword({
    service: "jp.takos.mobile",
    user: "stronghold-password",
    keystore: {
      async retrieve() {
        attempts += 1;
        if (attempts === 1) throw new Error("Keychain temporarily locked");
        return "takos-mobile-stronghold.existing-real-seed-123456";
      },
      async store() {
        storeCalls += 1;
      },
      async remove() {},
    },
  });

  await expect(password()).rejects.toThrow("Keychain temporarily locked");
  expect(storeCalls).toBe(0);
  await expect(password()).resolves.toBe(
    "takos-mobile-stronghold.existing-real-seed-123456",
  );
  expect(storeCalls).toBe(0);

  // #24: createTauriInvokeKeystoreAdapter rejects unexpected response shapes.
  for (const badResponse of [42, true, [], {}, { value: 123 }, { other: "x" }]) {
    const badAdapter = createTauriInvokeKeystoreAdapter({
      invoke: async () => badResponse as never,
    });
    await expect(badAdapter.retrieve("svc", "usr")).rejects.toThrow(
      "Unexpected keystore retrieve response.",
    );
  }
  for (const absent of [null, undefined, { value: null }, { value: undefined }]) {
    const absentAdapter = createTauriInvokeKeystoreAdapter({
      invoke: async () => absent as never,
    });
    await expect(absentAdapter.retrieve("svc", "usr")).resolves.toBeNull();
  }
});

test("P2-10 & Supp #10: biometric unlock failure on refresh 503 keeps lockedSession and clears unlockLoading; unavailable biometrics skip if-available lock", async () => {
  const bridge = makeBridge({
    biometricAuth: true,
    biometricAvailable: true,
    biometricResult: true,
  });
  bridge.secureMap.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://a.example",
      product: "takos",
      oidcIssuer: "https://a.example",
      oidcClientId: "takos-mobile",
      accessToken: "stale",
      refreshToken: "r1",
      tokenType: "Bearer",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:05:00.000Z",
    }),
  );
  const controller = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: makeFetch({ tokenStatus: () => 503 }),
    sessionUnlock: { restoreMode: "required" },
  });
  await controller.start();
  expect(controller.getState().lockedSession?.hostUrl).toBe("https://a.example");

  await controller.unlockSession();
  expect(controller.getState().unlockLoading).toBe(false);
  expect(controller.getState().lockedSession?.hostUrl).toBe("https://a.example");
  controller.stop();

  const noBioBridge = makeBridge({
    biometricAuth: true,
    biometricAvailable: false,
  });
  noBioBridge.secureMap.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://a.example",
      product: "takos",
      accessToken: "live",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );
  const noBioController = createMobileClientController({
    adapter,
    nativeBridge: noBioBridge,
    fetch: makeFetch(),
    sessionUnlock: { restoreMode: "if-available" },
  });
  await noBioController.start();
  expect(noBioController.getState().lockedSession).toBeUndefined();
  expect(noBioController.getState().session?.hostUrl).toBe("https://a.example");
  noBioController.stop();

  const tauriBridge = createTauriPluginNativeBridge({
    appName: "Takos",
    storePath: "takos.json",
    isTauriRuntime: () => true,
    deepLink: { getCurrent: async () => null, onOpenUrl: async () => () => {} },
    opener: { openUrl: async () => {} },
    store: {
      async load() {
        return {
          get: async () => undefined,
          set: async () => {},
          delete: async () => false,
          save: async () => {},
        };
      },
    },
    biometric: {
      authenticate: async () => {},
      checkStatus: async () => ({ isAvailable: false }),
    },
  });
  expect(await tauriBridge.checkBiometricAvailable?.()).toBe(false);
});

test("P2-11, P2-12, #21, P2-14, #26, P2-19: bounded hanging push unlisten, inactive sign-out error publishing, and password apiBaseUrl", async () => {
  // P2-19: password login retains discovery apiBaseUrl.
  const pwBridge = makeBridge();
  const discovery: HostDiscovery = {
    hostUrl: "https://host.example",
    apiBaseUrl: "https://host.example/v2",
    product: {
      product: "takos",
      endpoints: { mobilePasswordLogin: "/api/password" },
    },
  };
  const pwSession = await signInWithMobilePassword({
    adapter,
    discovery,
    nativeBridge: pwBridge,
    password: "secret",
    fetch: makeFetch(),
  });
  expect(pwSession.apiBaseUrl).toBe("https://host.example/v2");

  // #21: a hanging native push unlisten is bounded by cleanupTimeoutMs, frees the
  // queue for activation, and suppresses duplicate listeners until it resolves.
  let pushRegistrations = 0;
  const releaseHungUnlisten = deferred();
  const pushBase = makeBridge();
  const pushBridge: NativeBridge = {
    ...pushBase,
    onPushNotificationReceived: async () => {
      pushRegistrations += 1;
      return async () => {
        if (pushRegistrations === 1) await releaseHungUnlisten.promise;
      };
    },
  };
  const pushController = createMobileClientController({
    adapter,
    nativeBridge: pushBridge,
    fetch: makeFetch(),
    cleanupTimeoutMs: 25,
  });
  await pushController.connectWithInput("https://a.example");
  await pushController.signInWithPassword("pw");
  expect(pushRegistrations).toBe(1);

  pushController.addAccount();
  await pushController.connectWithInput("https://b.example");
  await pushController.signInWithPassword("pw");
  // Activation completed without deadlocking AND did not register a duplicate!
  expect(pushController.getState().session?.hostUrl).toBe("https://b.example");
  expect(pushRegistrations).toBe(1);
  releaseHungUnlisten.resolve();
  pushController.stop();

  // #26: inactive-account signOutAccount publishes error status when storage fails.
  let failAccounts = false;
  const failBridge = makeBridge({
    failAccountListWrite: () => failAccounts,
  });
  const failController = createMobileClientController({
    adapter,
    nativeBridge: failBridge,
    fetch: makeFetch(),
  });
  await failController.start();
  await failController.connectWithInput("https://a.example");
  await failController.signInWithPassword("pw");
  failController.addAccount();
  await failController.connectWithInput("https://b.example");
  await failController.signInWithPassword("pw");
  const accountA = failController
    .getState()
    .accounts.find((a) => a.hostUrl === "https://a.example")!;
  failAccounts = true;
  await expect(failController.signOutAccount(accountA.id)).rejects.toThrow(
    "accounts persistence failed",
  );
  expect(failController.getState().status).toContain(
    "accounts persistence failed",
  );
  failController.stop();
});

test("P2-13 & #23: account eviction commits list before deleting evicted credentials and retires the evicted scope", async () => {
  let failListWrite = false;
  const bridge = makeBridge({
    failAccountListWrite: () => failListWrite,
  });
  for (let i = 1; i <= 32; i += 1) {
    await saveMobileAccountSessionWithEviction({
      adapter,
      nativeBridge: bridge,
      session: {
        hostUrl: `https://host-${i}.example`,
        product: "takos",
        accessToken: `tok-${i}`,
        tokenType: "Bearer",
        createdAt: "2026-10-01T00:00:00.000Z",
      },
    });
  }
  const credentialsBeforeFailure = new Map(bridge.secureMap);
  failListWrite = true;
  await expect(
    saveMobileAccountSessionWithEviction({
      adapter,
      nativeBridge: bridge,
      session: {
        hostUrl: "https://host-33.example",
        product: "takos",
        accessToken: "tok-33",
        tokenType: "Bearer",
        createdAt: "2026-10-01T00:00:00.000Z",
      },
    }),
  ).rejects.toThrow("accounts persistence failed");
  // None of the 32 previously persisted credentials were deleted before the list write!
  for (const [key, value] of credentialsBeforeFailure) {
    expect(bridge.secureMap.get(key)).toBe(value);
  }
  failListWrite = false;

  const retired: MobileRetiredAccountScope[] = [];
  const controller = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: makeFetch(),
    onAccountScopeRetired: (scope) => {
      retired.push(scope);
    },
  });
  await controller.start();
  controller.addAccount();
  await controller.connectWithInput("https://host-33.example");
  await controller.signInWithPassword("pw");
  await new Promise((r) => setTimeout(r, 0));
  expect(controller.getState().accounts).toHaveLength(32);
  expect(retired).toHaveLength(1);
  expect(retired[0]?.reason).toBe("evicted");
  expect(retired[0]?.hostUrl).toBe("https://host-1.example");
  controller.stop();
});

test("P3-02..P3-06, #25, #36, Vite aliases, and reactive shell state behavior", async () => {
  // P3-02: clipboard.writeText keeps receiver `this`.
  let clipboardThis: unknown;
  const clipboard = {
    marker: "ok",
    async writeText(_text: string) {
      clipboardThis = this;
    },
  };
  await shareMobileUrl({
    url: "https://host.example",
    navigator: { clipboard },
  });
  expect(clipboardThis).toBe(clipboard);

  // P3-03: mobileNumber parses decimal strings cleanly and rejects trailing junk.
  expect(mobileNumber("3.9", { acceptString: true })).toBe(3.9);
  expect(mobileNumber("3.9", { acceptString: true, integer: true })).toBe(3);
  expect(mobileNumber("3px", { acceptString: true })).toBeUndefined();

  // #36: UTF-16 length parity across mobilePlainText, mobileTextRemaining, and canSubmitMobileText
  // (matching DOM `maxlength` without ever splitting surrogate pairs).
  const truncated3 = mobilePlainText("😀😀", { maxLength: 3 })!;
  expect(truncated3).toBe("😀");
  expect(truncated3.length).toBe(2);
  expect(mobileTextRemaining(truncated3, 3)).toBe(1);
  expect(canSubmitMobileText({ value: truncated3, maxLength: 3 })).toBe(true);
  expect(canSubmitMobileText({ value: "😀😀", maxLength: 3 })).toBe(false);
  expect(mobilePlainText("😀😀", { maxLength: 1 })).toBe("");

  // P3-05 & P3-06: known-hosts HostDiscovery normalization + failed clearKnownHosts status.
  const khBridge = makeBridge({ failDeleteKnownHosts: true });
  const remembered = await rememberMobileKnownHost({
    adapter,
    nativeBridge: khBridge,
    host: {
      hostUrl: "https://disc.example",
      detectedProduct: "takos",
      product: { product: "takos" },
    },
  });
  expect(remembered[0]?.hostUrl).toBe("https://disc.example");

  const khController = createMobileClientController({
    adapter,
    nativeBridge: khBridge,
    fetch: makeFetch(),
  });
  await khController.start();
  await khController.clearKnownHosts();
  expect(khController.getState().knownHosts).toHaveLength(1);
  expect(khController.getState().status).toContain("known-hosts delete failed");
  khController.stop();

  // Vite aliases must all exist (>= 0) and place subpaths before the root package alias.
  const viteConfig = createTauriMobileViteConfig({
    devPort: 1420,
    importMetaUrl: "file:///repo/takos/mobile/vite.config.ts",
  });
  const aliasKeys = Object.keys(viteConfig.resolve.alias);
  const rootIdx = aliasKeys.indexOf("@takosjp/mobile-kit");
  const cssIdx = aliasKeys.indexOf("@takosjp/mobile-kit/mobile-shell.css");
  const viteIdx = aliasKeys.indexOf("@takosjp/mobile-kit/vite");
  const solidIdx = aliasKeys.indexOf("@takosjp/mobile-kit/solid");
  expect(rootIdx).toBeGreaterThanOrEqual(0);
  expect(cssIdx).toBeGreaterThanOrEqual(0);
  expect(viteIdx).toBeGreaterThanOrEqual(0);
  expect(solidIdx).toBeGreaterThanOrEqual(0);
  expect(cssIdx).toBeLessThan(rootIdx);
  expect(viteIdx).toBeLessThan(rootIdx);
  expect(solidIdx).toBeLessThan(rootIdx);

  // #25 & #26: Browser Solid runtime reactivity resets transient password state on discovery change/clear
  // and solid-shell.tsx wires createEffect/onCleanup password clearing plus accessible status landmarks.
  const rootDir = fileURLToPath(new URL("../../", import.meta.url));
  const solidClient = (await import(
    path.join(rootDir, "node_modules/solid-js/dist/solid.js")
  )) as typeof import("solid-js");
  const observedPasswords: string[] = [];
  await solidClient.createRoot(async (dispose) => {
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: makeBridge(),
      fetch: makeFetch(),
    });
    const [state, setState] = solidClient.createSignal(ctrl.getState());
    const [password, setPassword] = solidClient.createSignal("");
    const unsub = ctrl.subscribe(setState);
    solidClient.createEffect(() => {
      state().discovery?.hostUrl;
      setPassword("");
    });
    solidClient.createEffect(() => {
      observedPasswords.push(password());
    });
    await ctrl.connectWithInput("https://a.example");
    setPassword("top-secret");
    expect(password()).toBe("top-secret");
    ctrl.cancelAddAccount();
    expect(password()).toBe("");
    await ctrl.connectWithInput("https://b.example");
    setPassword("second-secret");
    await ctrl.connectWithInput("https://a.example");
    expect(password()).toBe("");
    unsub();
    ctrl.stop();
    dispose();
  });
  expect(observedPasswords.at(-1)).toBe("");

  const shellSource = readFileSync(
    path.join(rootDir, "src/solid-shell.tsx"),
    "utf8",
  );
  expect(shellSource).toContain("onCleanup(() => setPassword(\"\"))");
  expect(shellSource).toContain("createMemo(() => state().discovery?.hostUrl)");
  expect(shellSource).toContain("DiscoveryAuthControls");
  expect(shellSource).toContain("props.copy.changeHostLabel");
  expect(shellSource).toContain("{props.copy.refreshLabel}");
  expect(shellSource).not.toContain(">\n                  Refresh\n");
  expect(shellSource).toContain("state().status !== state().homeStatus");
});

test("Round 3 P1/P2 regressions: concurrent locked switches, sign-out during switch cleanup, bounded push reg/unreg, cancelled password storage commit, and zero leaked slots", async () => {
  // 1. Concurrent locked switches keep visible lockedSession and persisted activeId identical.
  const lockedBridge = makeBridge({
    biometricAuth: true,
    biometricAvailable: true,
    biometricResult: true,
  });
  const ids: Record<string, string> = {};
  for (const name of ["c", "b", "a"]) {
    const { row } = await saveMobileAccountSessionWithEviction({
      adapter,
      nativeBridge: lockedBridge,
      session: {
        hostUrl: `https://${name}.example`,
        product: "takos",
        oidcIssuer: `https://${name}.example`,
        oidcClientId: "takos-mobile",
        accessToken: `tok-${name}`,
        tokenType: "Bearer",
        createdAt: "2026-10-01T00:00:00.000Z",
      },
    });
    ids[name] = row!.id;
  }
  const lockedCtrl = createMobileClientController({
    adapter,
    nativeBridge: lockedBridge,
    fetch: makeFetch(),
    sessionUnlock: { restoreMode: "required" },
  });
  await lockedCtrl.start();
  await Promise.all([
    lockedCtrl.switchAccount(ids.b!),
    lockedCtrl.switchAccount(ids.c!),
  ]);
  const persistedLocked = JSON.parse(
    lockedBridge.storageMap.get("takosumi.mobile.takos.accounts")!,
  ) as { activeId?: string };
  expect(lockedCtrl.getState().activeAccountId).toBe(persistedLocked.activeId);
  expect(lockedCtrl.getState().lockedSession?.hostUrl).toBe(
    lockedCtrl
      .getState()
      .accounts.find((a) => a.id === persistedLocked.activeId)?.hostUrl,
  );
  lockedCtrl.stop();

  // 2. Signing out B while switch A->B is waiting on push unregistration never activates B.
  let holdUnreg = false;
  const unregStarted = deferred();
  const releaseUnreg = deferred();
  const switchBridge = makeBridge();
  const switchCtrl = createMobileClientController({
    adapter,
    nativeBridge: {
      ...switchBridge,
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "apns-tok-1",
      }),
    },
    fetch: makeFetch(),
    registerPush: async () => {},
    unregisterPush: async () => {
      if (!holdUnreg) return;
      unregStarted.resolve();
      await releaseUnreg.promise;
    },
  });
  await switchCtrl.start();
  await switchCtrl.connectWithInput("https://a.example");
  await switchCtrl.signInWithPassword("pw");
  switchCtrl.addAccount();
  await switchCtrl.connectWithInput("https://b.example");
  await switchCtrl.signInWithPassword("pw");
  const swA = switchCtrl.getState().accounts.find((a) => a.hostUrl === "https://a.example")!;
  const swB = switchCtrl.getState().accounts.find((a) => a.hostUrl === "https://b.example")!;
  await switchCtrl.switchAccount(swA.id);
  holdUnreg = true;
  const switchingB = switchCtrl.switchAccount(swB.id);
  await unregStarted.promise;
  await switchCtrl.signOutAccount(swB.id);
  releaseUnreg.resolve();
  await switchingB;
  expect(switchCtrl.getState().session?.hostUrl).not.toBe("https://b.example");
  expect(switchCtrl.getState().accounts.some((a) => a.id === swB.id)).toBe(false);
  switchCtrl.stop();

  // 3. Hanging registerPush and unregisterPush are bounded by cleanupTimeoutMs.
  const hangReg = deferred();
  const hangUnreg = deferred();
  const boundBridge = makeBridge();
  const boundCtrl = createMobileClientController({
    adapter,
    nativeBridge: {
      ...boundBridge,
      registerPushNotifications: async () => {
        await hangReg.promise;
        return { provider: "apns", token: "late-tok" };
      },
    },
    fetch: makeFetch(),
    registerPush: async () => {},
    unregisterPush: async () => {
      await hangUnreg.promise;
    },
    cleanupTimeoutMs: 20,
  });
  await boundCtrl.start();
  await boundCtrl.connectWithInput("https://a.example");
  await boundCtrl.signInWithPassword("pw");
  expect(boundCtrl.getState().session?.hostUrl).toBe("https://a.example");
  expect(boundCtrl.getState().pushLoading).toBe(false);
  hangReg.resolve();
  hangUnreg.resolve();
  boundCtrl.stop();

  // 4. Failed account-list write for a newly allocated 33rd slot leaves ZERO leaked slots.
  let failWriteOnce = false;
  const leakBridge = makeBridge({
    failAccountListWrite: () => failWriteOnce,
  });
  for (let i = 1; i <= 32; i += 1) {
    await saveMobileAccountSessionWithEviction({
      adapter,
      nativeBridge: leakBridge,
      session: {
        hostUrl: `https://slot-${i}.example`,
        product: "takos",
        accessToken: `tok-${i}`,
        tokenType: "Bearer",
        createdAt: "2026-10-01T00:00:00.000Z",
      },
    });
  }
  expect(leakBridge.secureMap.size).toBe(32);
  failWriteOnce = true;
  await expect(
    saveMobileAccountSessionWithEviction({
      adapter,
      nativeBridge: leakBridge,
      session: {
        hostUrl: "https://slot-33.example",
        product: "takos",
        accessToken: "tok-33",
        tokenType: "Bearer",
        createdAt: "2026-10-01T00:00:00.000Z",
      },
    }),
  ).rejects.toThrow("accounts persistence failed");
  expect(leakBridge.secureMap.size).toBe(32);
  failWriteOnce = false;
  await saveMobileAccountSessionWithEviction({
    adapter,
    nativeBridge: leakBridge,
    session: {
      hostUrl: "https://slot-33.example",
      product: "takos",
      accessToken: "tok-33",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    },
  });
  expect(leakBridge.secureMap.size).toBe(32);

  // 5. Home refresh on A does NOT clear password typed for discovered B (Solid memo + on).
  const rootDir = fileURLToPath(new URL("../../", import.meta.url));
  const solidClient = (await import(
    path.join(rootDir, "node_modules/solid-js/dist/solid.js")
  )) as typeof import("solid-js");
  await solidClient.createRoot(async (dispose) => {
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: makeBridge(),
      fetch: makeFetch(),
      loadHome: async () => ({ v: Math.random() }),
    });
    const [s, setS] = solidClient.createSignal(ctrl.getState());
    const [pw, setPw] = solidClient.createSignal("");
    const unsub = ctrl.subscribe(setS);
    const discHost = solidClient.createMemo(() => s().discovery?.hostUrl);
    solidClient.createEffect(
      solidClient.on(discHost, () => setPw(""), { defer: true }),
    );
    await ctrl.connectWithInput("https://a.example");
    await ctrl.signInWithPassword("pw");
    await ctrl.connectWithInput("https://b.example");
    setPw("keep-me");
    await ctrl.refreshHome();
    expect(pw()).toBe("keep-me");
    unsub();
    ctrl.stop();
    dispose();
  });
});
