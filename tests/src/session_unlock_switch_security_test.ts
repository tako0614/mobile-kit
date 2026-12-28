import { expect, test } from "bun:test";
import {
  createMobileClientController,
  mobileAccountSessionStorageKey,
  type FetchLike,
  type MobileProductAdapter,
  type MobileSession,
  type NativeBridge,
} from "../../src/index.ts";
import { saveMobileAccountSessionWithEviction } from "../../src/accounts.ts";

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

const accountsListKey = "takosumi.mobile.takos.accounts";

function makeBridge(options: {
  readonly storageMap?: Map<string, string>;
  readonly secureMap?: Map<string, string>;
  readonly biometricAuth?: boolean;
  readonly biometricAvailable?: boolean;
  readonly onBiometricAuth?: () => Promise<boolean> | boolean;
  readonly failAccountListWrite?: () => boolean;
  readonly withPush?: boolean;
} = {}) {
  const storage = options.storageMap ?? new Map<string, string>();
  const secure = options.secureMap ?? new Map<string, string>();
  let biometricCalls = 0;

  const bridge: NativeBridge & {
    readonly storageMap: Map<string, string>;
    readonly secureMap: Map<string, string>;
    readonly getBiometricCalls: () => number;
  } = {
    storageMap: storage,
    secureMap: secure,
    getBiometricCalls: () => biometricCalls,
    capabilities: {
      launchPayload: true,
      launchPayloadEvents: false,
      externalBrowser: true,
      inAppBrowser: false,
      qrScanner: false,
      localNotifications: false,
      pushNotifications: Boolean(options.withPush),
      biometricAuth: Boolean(options.biometricAuth),
      callIntent: false,
      clipboardText: false,
      secureStorage: true,
      persistentStorage: true,
    },
    storage: {
      kind: "device-persistent",
      async get(key) {
        return storage.get(key);
      },
      async set(key, value) {
        if (key.endsWith(".accounts") && options.failAccountListWrite?.()) {
          throw new Error("accounts persistence failed");
        }
        storage.set(key, value);
      },
      async delete(key) {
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
    async openExternalUrl() {},
    registerPushNotifications: options.withPush
      ? async ({ hostUrl }) => ({
          provider: "apns",
          token: `push-token-${new URL(hostUrl).hostname}`,
        })
      : undefined,
    authenticateBiometric: options.biometricAuth
      ? async () => {
          biometricCalls += 1;
          return options.onBiometricAuth
            ? await options.onBiometricAuth()
            : true;
        }
      : undefined,
    checkBiometricAvailable:
      options.biometricAvailable !== undefined
        ? async () => options.biometricAvailable!
        : undefined,
  };
  return bridge;
}

function makeFetch(options: {
  readonly onRevoke?: (origin: string) => Promise<void> | void;
  readonly tokenStatus?: (origin: string) => number;
  readonly tokenBody?: (origin: string) => Record<string, unknown> | undefined;
} = {}): FetchLike {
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
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
        revocation_endpoint: `${origin}/oauth/revoke`,
      });
    }
    if (url.pathname === "/oauth/revoke" && init?.method === "POST") {
      await options.onRevoke?.(origin);
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/oauth/token" && init?.method === "POST") {
      const status = options.tokenStatus?.(origin) ?? 200;
      if (status !== 200) {
        const body = options.tokenBody?.(origin);
        return body
          ? Response.json(body, { status })
          : new Response(null, { status });
      }
      return Response.json({
        access_token: `refreshed-${url.hostname}`,
        refresh_token: `refresh-next-${url.hostname}`,
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    if (url.pathname === "/api/password" && init?.method === "POST") {
      return Response.json({
        access_token: `pw-token-${url.hostname}`,
        token_type: "Bearer",
      });
    }
    return new Response(null, { status: 404 });
  };
}

async function seedAccount(
  bridge: NativeBridge,
  hostUrl: string,
  extra: Partial<MobileSession> = {},
): Promise<string> {
  const { row } = await saveMobileAccountSessionWithEviction({
    adapter,
    nativeBridge: bridge,
    session: {
      hostUrl,
      product: "takos",
      oidcIssuer: hostUrl,
      oidcClientId: "takos-mobile",
      accessToken: `access-${new URL(hostUrl).hostname}`,
      refreshToken: `refresh-${new URL(hostUrl).hostname}`,
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
      ...extra,
    },
  });
  return row!.id;
}

test("Path A: locked-screen signOut never flashes unlocked remaining accounts or permits switchAccount bypass during slow revocation", async () => {
  for (const restoreMode of ["required", "if-available"] as const) {
    const revokeStarted = deferred();
    const releaseRevoke = deferred();
    let revokeCount = 0;

    const bridge = makeBridge({
      biometricAuth: true,
      biometricAvailable: true,
      onBiometricAuth: () => true,
    });
    const idA = await seedAccount(bridge, "https://a.example");
    await seedAccount(bridge, "https://b.example");

    const loadedHosts: string[] = [];
    const unlockedWindowObserved: boolean[] = [];
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeFetch({
        onRevoke: async (origin) => {
          if (origin === "https://b.example") {
            revokeCount += 1;
            if (revokeCount === 1) {
              revokeStarted.resolve();
              await releaseRevoke.promise;
            }
          }
        },
      }),
      sessionUnlock: { restoreMode },
      loadHome: async (session) => {
        loadedHosts.push(session.hostUrl);
        return { host: session.hostUrl };
      },
    });
    await ctrl.start();
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://b.example");

    const unsubscribe = ctrl.subscribe((s) => {
      if (!s.session && !s.lockedSession && s.accounts.length > 0) {
        unlockedWindowObserved.push(true);
      }
    });

    const signingOut = ctrl.signOut();
    await revokeStarted.promise;
    // Allow local storage removal + remaining-account lock to settle while
    // network revocation is still blocked in flight.
    await new Promise((resolve) => setTimeout(resolve, 10));

    // While revocation is still pending, remaining account A must already be
    // locked, never exposed unlocked, and switchAccount(idA) must not activate it.
    expect(unlockedWindowObserved).toEqual([]);
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(ctrl.getState().activeAccountId).toBe(idA);

    await ctrl.switchAccount(idA);
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(loadedHosts).toEqual([]);
    expect(bridge.getBiometricCalls()).toBe(0);

    releaseRevoke.resolve();
    await signingOut;
    unsubscribe();

    expect(unlockedWindowObserved).toEqual([]);
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(loadedHosts).toEqual([]);
    expect(bridge.getBiometricCalls()).toBe(0);

    // Positive control: explicit biometric unlock activates account A.
    await ctrl.unlockSession();
    expect(bridge.getBiometricCalls()).toBe(1);
    expect(ctrl.getState().lockedSession).toBeUndefined();
    expect(ctrl.getState().session?.hostUrl).toBe("https://a.example");
    expect(loadedHosts).toEqual(["https://a.example"]);
    ctrl.stop();
  }

  // Also test switchAccount(idA) invoked immediately (before storage removal
  // finishes) during locked-screen signOut: must still lock A, never activate A.
  {
    const bridge = makeBridge({
      biometricAuth: true,
      biometricAvailable: true,
    });
    const idA = await seedAccount(bridge, "https://a.example");
    await seedAccount(bridge, "https://b.example");
    let homeLoads = 0;
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeFetch(),
      sessionUnlock: { restoreMode: "required" },
      loadHome: async () => {
        homeLoads += 1;
        return { ok: true };
      },
    });
    await ctrl.start();
    const signingOut = ctrl.signOut();
    const switching = ctrl.switchAccount(idA);
    await Promise.all([signingOut, switching]);
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(ctrl.getState().activeAccountId).toBe(idA);
    expect(homeLoads).toBe(0);
    expect(bridge.getBiometricCalls()).toBe(0);
    ctrl.stop();
  }
});

test("Path A bonus: storage error during locked-screen signOut preserves lockedSession and blocks switchAccount bypass", async () => {
  // Single locked account (storage.delete fails).
  {
    let failWrite = false;
    const bridge = makeBridge({
      biometricAuth: true,
      biometricAvailable: true,
      failAccountListWrite: () => failWrite,
    });
    const idA = await seedAccount(bridge, "https://a.example");

    let homeLoads = 0;
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeFetch(),
      sessionUnlock: { restoreMode: "required" },
      loadHome: async () => {
        homeLoads += 1;
        return { ok: true };
      },
    });
    await ctrl.start();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");

    failWrite = true;
    await expect(ctrl.signOut()).rejects.toThrow("accounts delete failed");
    failWrite = false;

    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");

    await ctrl.switchAccount(idA);
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(homeLoads).toBe(0);
    expect(bridge.getBiometricCalls()).toBe(0);
    ctrl.stop();
  }

  // Two locked accounts (storage.set fails).
  {
    let failWrite = false;
    const bridge = makeBridge({
      biometricAuth: true,
      biometricAvailable: true,
      failAccountListWrite: () => failWrite,
    });
    const idA = await seedAccount(bridge, "https://a.example");
    await seedAccount(bridge, "https://b.example");

    let homeLoads = 0;
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeFetch(),
      sessionUnlock: { restoreMode: "required" },
      loadHome: async () => {
        homeLoads += 1;
        return { ok: true };
      },
    });
    await ctrl.start();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://b.example");

    failWrite = true;
    await expect(ctrl.signOut()).rejects.toThrow("accounts persistence failed");
    failWrite = false;

    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://b.example");

    await ctrl.switchAccount(idA);
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(homeLoads).toBe(0);
    expect(bridge.getBiometricCalls()).toBe(0);
    ctrl.stop();
  }
});

test("Path B: cold start with unset activeId, missing active slot retirement, and retireInvalidatedSession keep remaining accounts locked", async () => {
  // B1: Cold start when activeId is absent in persisted storage (both restore modes).
  for (const restoreMode of ["required", "if-available"] as const) {
    const bridge = makeBridge({
      biometricAuth: true,
      biometricAvailable: true,
    });
    const idA = await seedAccount(bridge, "https://a.example");
    const parsed = JSON.parse(bridge.storageMap.get(accountsListKey)!) as {
      activeId?: string;
      accounts: unknown[];
    };
    delete parsed.activeId;
    bridge.storageMap.set(accountsListKey, JSON.stringify(parsed));

    let homeLoads = 0;
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeFetch(),
      sessionUnlock: { restoreMode },
      loadHome: async () => {
        homeLoads += 1;
        return { ok: true };
      },
    });
    await ctrl.start();
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(ctrl.getState().activeAccountId).toBe(idA);

    await ctrl.switchAccount(idA);
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(homeLoads).toBe(0);
    expect(bridge.getBiometricCalls()).toBe(0);
    ctrl.stop();
  }

  // B2: Cold start when the active account's credential slot is missing and retired.
  {
    const bridge = makeBridge({
      biometricAuth: true,
      biometricAvailable: true,
    });
    const idA = await seedAccount(bridge, "https://a.example");
    const idB = await seedAccount(bridge, "https://b.example");
    bridge.secureMap.delete(mobileAccountSessionStorageKey(adapter, idB));

    let homeLoads = 0;
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeFetch(),
      sessionUnlock: { restoreMode: "required" },
      loadHome: async () => {
        homeLoads += 1;
        return { ok: true };
      },
    });
    await ctrl.start();
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(ctrl.getState().activeAccountId).toBe(idA);
    expect(ctrl.getState().accounts.map((a) => a.id)).toEqual([idA]);
    expect(homeLoads).toBe(0);
    ctrl.stop();
  }

  // B3: retireInvalidatedSession removes invalidated active B leaving A with unset activeId.
  {
    const bridge = makeBridge({
      biometricAuth: true,
      biometricAvailable: true,
    });
    const idA = await seedAccount(bridge, "https://a.example");
    await seedAccount(bridge, "https://b.example", {
      expiresAt: "2020-01-01T00:00:00.000Z",
    });

    const loadedHosts: string[] = [];
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeFetch({
        tokenStatus: (origin) => (origin === "https://b.example" ? 400 : 200),
        tokenBody: (origin) =>
          origin === "https://b.example"
            ? { error: "invalid_grant" }
            : undefined,
      }),
      sessionUnlock: { restoreMode: "required" },
      loadHome: async (session) => {
        loadedHosts.push(session.hostUrl);
        return { host: session.hostUrl };
      },
    });
    await ctrl.start();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://b.example");

    // Unlocking B triggers refresh 400 invalid_grant -> B retired, activeId unset.
    await ctrl.unlockSession();
    expect(bridge.getBiometricCalls()).toBe(1);
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession).toBeUndefined();
    expect(ctrl.getState().activeAccountId).toBeUndefined();
    expect(ctrl.getState().accounts.map((a) => a.id)).toEqual([idA]);

    // Switching to remaining saved account A MUST lock A, never activate it directly.
    await ctrl.switchAccount(idA);
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(ctrl.getState().activeAccountId).toBe(idA);
    expect(loadedHosts).toEqual([]);
    expect(bridge.getBiometricCalls()).toBe(1);

    // Positive control: unlocking A after biometric auth activates A.
    await ctrl.unlockSession();
    expect(bridge.getBiometricCalls()).toBe(2);
    expect(ctrl.getState().session?.hostUrl).toBe("https://a.example");
    expect(ctrl.getState().lockedSession).toBeUndefined();
    expect(loadedHosts).toEqual(["https://a.example"]);
    ctrl.stop();
  }
});

test("Path C: signing into an attacker host cannot unlock pre-existing saved accounts via switchAccount, route handoff, or signOut", async () => {
  for (const restoreMode of ["required", "if-available"] as const) {
    const bridge = makeBridge({
      biometricAuth: true,
      biometricAvailable: true,
      withPush: true,
    });
    const idVictim = await seedAccount(bridge, "https://victim.example");
    await seedAccount(bridge, "https://expired.example", {
      expiresAt: "2020-01-01T00:00:00.000Z",
    });

    const loadedHosts: string[] = [];
    const openedRoutes: string[] = [];
    const unregisteredHosts: string[] = [];
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeFetch({
        tokenStatus: (origin) =>
          origin === "https://expired.example" ? 400 : 200,
        tokenBody: (origin) =>
          origin === "https://expired.example"
            ? { error: "invalid_grant" }
            : undefined,
      }),
      sessionUnlock: { restoreMode },
      loadHome: async (session) => {
        loadedHosts.push(session.hostUrl);
        return { host: session.hostUrl };
      },
      openHostRoute: async ({ url }) => {
        openedRoutes.push(url);
      },
      registerPush: async () => {},
      unregisterPush: async ({ session }) => {
        unregisteredHosts.push(session.hostUrl);
      },
    });
    await ctrl.start();

    // Attacker signs into an attacker-controlled host (populates state.session).
    await ctrl.connectWithInput("https://evil.example");
    await ctrl.signInWithPassword("pw");
    expect(ctrl.getState().session?.hostUrl).toBe("https://evil.example");
    expect(ctrl.getState().pushRegistration?.token).toBe(
      "push-token-evil.example",
    );

    // Attack C1: direct switchAccount to pre-existing victim account must lock victim
    // and tear down evil.example session + push registration.
    await ctrl.switchAccount(idVictim);
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe(
      "https://victim.example",
    );
    expect(ctrl.getState().activeAccountId).toBe(idVictim);
    expect(ctrl.getState().pushRegistration).toBeUndefined();
    expect(unregisteredHosts).toContain("https://evil.example");
    expect(loadedHosts).not.toContain("https://victim.example");
    expect(bridge.getBiometricCalls()).toBe(0);

    // Attack C2: sign into evil.example again, then trigger a route deep-link for victim.example.
    await ctrl.connectWithInput("https://evil.example");
    await ctrl.signInWithPassword("pw");
    expect(ctrl.getState().session?.hostUrl).toBe("https://evil.example");

    await ctrl.handleLaunchPayload("https://victim.example/secret-room");
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe(
      "https://victim.example",
    );
    expect(openedRoutes).toEqual([]);
    expect(loadedHosts).not.toContain("https://victim.example");
    expect(bridge.getBiometricCalls()).toBe(0);

    // Attack C3: sign into evil.example again, then signOut hoping auto-switch activates victim.
    await ctrl.connectWithInput("https://evil.example");
    await ctrl.signInWithPassword("pw");
    expect(ctrl.getState().session?.hostUrl).toBe("https://evil.example");

    await ctrl.signOut();
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession).toBeDefined();
    expect(ctrl.getState().lockedSession?.hostUrl).not.toBe(
      "https://evil.example",
    );
    expect(loadedHosts).not.toContain("https://victim.example");
    expect(bridge.getBiometricCalls()).toBe(0);

    // Positive control: explicit biometric unlock opens victim.example.
    await ctrl.switchAccount(idVictim);
    await ctrl.unlockSession();
    expect(bridge.getBiometricCalls()).toBe(1);
    expect(ctrl.getState().session?.hostUrl).toBe("https://victim.example");
    expect(ctrl.getState().lockedSession).toBeUndefined();
    expect(loadedHosts).toContain("https://victim.example");
    ctrl.stop();
  }
});

test("Positive controls: freshly signed-in accounts switch cleanly in-lifecycle, stop+start re-locks, and unavailable if-available switches without lock", async () => {
  // 1. Freshly signed-in accounts under restoreMode='required' can switch freely in the same lifecycle.
  const bridge = makeBridge({
    biometricAuth: true,
    biometricAvailable: true,
  });
  const ctrl = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: makeFetch(),
    sessionUnlock: { restoreMode: "required" },
  });
  await ctrl.start();
  await ctrl.connectWithInput("https://a.example");
  await ctrl.signInWithPassword("pw");
  const idA = ctrl.getState().activeAccountId!;
  ctrl.addAccount();
  await ctrl.connectWithInput("https://b.example");
  await ctrl.signInWithPassword("pw");
  const idB = ctrl.getState().activeAccountId!;
  expect(ctrl.getState().session?.hostUrl).toBe("https://b.example");

  await ctrl.switchAccount(idA);
  expect(ctrl.getState().session?.hostUrl).toBe("https://a.example");
  expect(ctrl.getState().lockedSession).toBeUndefined();
  expect(bridge.getBiometricCalls()).toBe(0);

  // 2. stop() clears unlockedAccountIds so restarting the same controller re-locks both A and B.
  ctrl.stop();
  await ctrl.start();
  expect(ctrl.getState().session).toBeUndefined();
  expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
  await ctrl.switchAccount(idB);
  expect(ctrl.getState().session).toBeUndefined();
  expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://b.example");
  ctrl.stop();

  // 3. Under restoreMode='if-available' with biometrics unavailable, unset activeId switch activates cleanly.
  const noBioBridge = makeBridge({
    biometricAuth: true,
    biometricAvailable: false,
  });
  const idNoBio = await seedAccount(noBioBridge, "https://a.example");
  const parsed = JSON.parse(noBioBridge.storageMap.get(accountsListKey)!) as {
    activeId?: string;
    accounts: unknown[];
  };
  delete parsed.activeId;
  noBioBridge.storageMap.set(accountsListKey, JSON.stringify(parsed));

  const noBioCtrl = createMobileClientController({
    adapter,
    nativeBridge: noBioBridge,
    fetch: makeFetch(),
    sessionUnlock: { restoreMode: "if-available" },
  });
  await noBioCtrl.start();
  expect(noBioCtrl.getState().lockedSession).toBeUndefined();
  await noBioCtrl.switchAccount(idNoBio);
  expect(noBioCtrl.getState().session?.hostUrl).toBe("https://a.example");
  expect(noBioCtrl.getState().lockedSession).toBeUndefined();
  noBioCtrl.stop();
});
