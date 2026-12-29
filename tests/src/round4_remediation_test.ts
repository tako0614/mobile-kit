import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createMobileApiClient,
  createMobileClientController,
  createTauriRoutedFetch,
  createTauriSafeFetch,
  discoverHost,
  ensureFreshMobileSession,
  fetchOptionalWire,
  fetchWire,
  installTauriSafeGlobalFetch,
  mobileSessionStorageKey,
  revokeMobileHostSession,
  revokeMobileOidcSession,
  type FetchLike,
  type MobileProductAdapter,
  type MobilePushRegistration,
  type MobileSession,
  type NativeBridge,
} from "../../src/index.ts";
import { mobileSessionNeedsRefresh } from "../../src/auth.ts";

const rootDir = fileURLToPath(new URL("../../", import.meta.url));
const doctorScript = path.join(rootDir, "scripts/check-tauri-mobile.mjs");

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTrackedResponse(
  status: number,
  options: { readonly headers?: HeadersInit; readonly bodyText?: string } = {},
) {
  let cancelled = false;
  const text = options.bodyText ?? "unread-body";
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(stream, {
    status,
    headers: options.headers,
  });
  return {
    response,
    wasCancelled: () => cancelled,
  };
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
  urlPlaceholder: "https://workspace.example.com",
  primaryActionLabel: "Connect",
  accentColor: "#166534",
  mobileScheme: "takos",
  oidcScopes: ["openid", "profile", "offline_access"],
};

function makeBridge(options: {
  readonly storageMap?: Map<string, string>;
  readonly secureMap?: Map<string, string>;
  readonly launchPayload?: string;
  readonly onGetLaunchPayload?: () => Promise<void> | void;
  readonly onStorageSet?: (key: string, value: string) => Promise<void> | void;
  readonly registerPushNotifications?: NativeBridge["registerPushNotifications"];
  readonly onPushTokenRefresh?: NativeBridge["onPushTokenRefresh"];
  readonly biometricAuth?: boolean;
  readonly checkBiometricAvailable?: () => Promise<boolean>;
  readonly authenticateBiometric?: () => Promise<boolean>;
} = {}) {
  const storage = options.storageMap ?? new Map<string, string>();
  const secure = options.secureMap ?? new Map<string, string>();
  const opened: string[] = [];
  const systemOpened: string[] = [];
  const launchHandlers = new Set<(payload: string) => void>();
  const bridge: NativeBridge & {
    readonly storageMap: Map<string, string>;
    readonly secureMap: Map<string, string>;
    readonly opened: string[];
    readonly systemOpened: string[];
    readonly emitLaunch: (payload: string) => void;
  } = {
    storageMap: storage,
    secureMap: secure,
    opened,
    systemOpened,
    emitLaunch(payload) {
      for (const handler of launchHandlers) handler(payload);
    },
    capabilities: {
      launchPayload: true,
      launchPayloadEvents: true,
      externalBrowser: true,
      inAppBrowser: false,
      qrScanner: false,
      localNotifications: false,
      pushNotifications: Boolean(options.registerPushNotifications),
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
        await options.onStorageSet?.(key, value);
        storage.set(key, value);
      },
      async delete(key) {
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
      await options.onGetLaunchPayload?.();
      return options.launchPayload;
    },
    async onLaunchPayload(handler) {
      launchHandlers.add(handler);
      return () => {
        launchHandlers.delete(handler);
      };
    },
    async openExternalUrl(url) {
      opened.push(url);
    },
    async openSystemUrl(url) {
      systemOpened.push(url);
    },
    registerPushNotifications: options.registerPushNotifications,
    onPushTokenRefresh: options.onPushTokenRefresh,
    authenticateBiometric: options.biometricAuth
      ? async () =>
          options.authenticateBiometric
            ? await options.authenticateBiometric()
            : true
      : undefined,
    checkBiometricAvailable: options.checkBiometricAvailable,
  };
  return bridge;
}

function makeHostFetch(options: {
  readonly onDiscovery?: (
    origin: string,
    signal?: AbortSignal | null,
  ) => Promise<void> | void;
  readonly onToken?: (origin: string) => Promise<void> | void;
  readonly onPasswordLogin?: (origin: string) => Promise<void> | void;
  readonly passwordExpiresIn?: number;
  readonly onLogout?: (origin: string, token: string) => void;
} = {}): FetchLike {
  let seq = 0;
  return async (input, init) => {
    const url = new URL(String(input));
    const origin = url.origin;
    if (url.pathname === "/.well-known/takosumi") {
      await options.onDiscovery?.(origin, init?.signal);
      return Response.json({ issuer: origin });
    }
    if (url.pathname === "/.well-known/takos") {
      return Response.json({
        product: "takos",
        issuer: origin,
        oidcClientId: "takos-mobile",
        auth: { oidc: true, password: true },
        endpoints: {
          mobilePasswordLogin: "/api/password",
          mobileLogout: "/api/logout",
        },
      });
    }
    if (url.pathname === "/.well-known/openid-configuration") {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/oauth/authorize`,
        token_endpoint: `${origin}/oauth/token`,
      });
    }
    if (url.pathname === "/oauth/token" && init?.method === "POST") {
      await options.onToken?.(origin);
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
        ...(options.passwordExpiresIn !== undefined
          ? { expires_in: options.passwordExpiresIn }
          : {}),
      });
    }
    if (url.pathname === "/api/logout" && init?.method === "POST") {
      const auth = new Headers(init.headers).get("authorization") ?? "";
      options.onLogout?.(origin, auth);
      return Response.json({ ok: true });
    }
    return new Response("", { status: 404 });
  };
}

test("R4 #1 [P0]: createTauriSafeFetch forwards Request.signal and cancels unread redirect bodies", async () => {
  const seenInits: Array<Record<string, unknown> | undefined> = [];
  const trackedRedirect = makeTrackedResponse(302, {
    headers: { location: "https://evil.example" },
  });
  const trackedNotModified = makeTrackedResponse(304);
  const trackedManual = makeTrackedResponse(307, {
    headers: { location: "https://other.example" },
  });
  let call = 0;

  const safeFetch = createTauriSafeFetch(async (_input, init) => {
    seenInits.push(init ? { ...(init as Record<string, unknown>) } : undefined);
    call += 1;
    if (call === 1) return trackedRedirect.response;
    if (call === 2) return trackedNotModified.response;
    if (call === 3) return trackedManual.response;
    return Response.json({ ok: true });
  });

  // 1. Request.signal is forwarded into init.signal when init?.signal === undefined,
  // and unread 302 body is cancelled before throwing.
  const controller = new AbortController();
  await expect(
    safeFetch(
      new Request("https://host.example/api", {
        redirect: "error",
        signal: controller.signal,
      }),
    ),
  ).rejects.toThrow("Unexpected redirect response.");
  expect(seenInits[0]?.signal).toBe(controller.signal);
  expect(seenInits[0]?.maxRedirections).toBe(0);
  expect(trackedRedirect.wasCancelled()).toBe(true);

  // 2. 304 Not Modified passes through without cancelling body.
  const res304 = await safeFetch("https://host.example/api", {
    redirect: "error",
  });
  expect(res304.status).toBe(304);
  expect(trackedNotModified.wasCancelled()).toBe(false);

  // 3. redirect: "manual" returns response to caller without cancelling body.
  const resManual = await safeFetch("https://host.example/api", {
    redirect: "manual",
  });
  expect(resManual.status).toBe(307);
  expect(trackedManual.wasCancelled()).toBe(false);

  // 4. Explicit init.signal (including null) takes precedence over Request.signal.
  const overrideController = new AbortController();
  await safeFetch(
    new Request("https://host.example/api", { signal: controller.signal }),
    { signal: overrideController.signal },
  );
  expect(seenInits[3]?.signal).toBe(overrideController.signal);

  await safeFetch(
    new Request("https://host.example/api", { signal: controller.signal }),
    { signal: null },
  );
  expect(seenInits[4]?.signal).toBeNull();
});

test("R4 #1 [P0]: createTauriRoutedFetch and installTauriSafeGlobalFetch prevent iOS ipc:// recursion, route internal/dev traffic natively, and stay idempotent", async () => {
  const nativeCalls: string[] = [];
  const tauriCalls: Array<{ readonly url: string; readonly maxRedirections?: number }> = [];

  const fakeNativeFetch: FetchLike = async (input) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    nativeCalls.push(url);
    return Response.json({ via: "native", url });
  };

  // Simulate iOS WKWebView plugin-http: tauriFetch internally calls target.fetch("ipc://localhost/plugin:http|fetch")!
  // With bare globalThis.fetch = createTauriSafeFetch(tauriFetch), this recurses infinitely.
  const fakeGlobal: { fetch: FetchLike } = { fetch: fakeNativeFetch };
  const simulatedTauriFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit & { maxRedirections?: number },
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    tauriCalls.push({ url, maxRedirections: init?.maxRedirections });
    // Trigger internal IPC through the patched global fetch just like Tauri v2 iOS!
    await fakeGlobal.fetch("ipc://localhost/plugin:http|fetch", {
      method: "POST",
    });
    return Response.json({ via: "tauri", url });
  };

  // Install twice -> strictly idempotent (same wrapper reference, no double-wrapping).
  const firstInstall = installTauriSafeGlobalFetch(simulatedTauriFetch, {
    target: fakeGlobal,
    baseHref: "http://192.168.1.20:1420/index.html",
  });
  const secondInstall = installTauriSafeGlobalFetch(simulatedTauriFetch, {
    target: fakeGlobal,
    baseHref: "http://192.168.1.20:1420/index.html",
  });
  expect(firstInstall.installed).toBe(true);
  expect(secondInstall.fetch).toBe(firstInstall.fetch);
  expect(fakeGlobal.fetch).toBe(firstInstall.fetch);

  // External HTTPS request routes through tauriFetch, whose internal ipc:// call routes cleanly to nativeFetch without recursion!
  const extRes = await fakeGlobal.fetch("https://host.example/.well-known/takos", {
    redirect: "error",
  });
  expect(await extRes.json()).toEqual({
    via: "tauri",
    url: "https://host.example/.well-known/takos",
  });
  expect(tauriCalls).toEqual([
    { url: "https://host.example/.well-known/takos", maxRedirections: 0 },
  ]);
  expect(nativeCalls).toEqual(["ipc://localhost/plugin:http|fetch"]);

  // All internal Tauri schemes, *.localhost IPC/asset subdomains, same-origin Vite dev assets, and invalid URLs stay on nativeFetch.
  nativeCalls.length = 0;
  tauriCalls.length = 0;
  const nativeTargets: Array<RequestInfo | URL> = [
    "ipc://localhost/plugin:store|get",
    "tauri://localhost/assets/index.js",
    "asset://localhost/image.png",
    "blob:https://host.example/1234",
    "data:text/plain;base64,aGk=",
    "file:///var/mobile/index.html",
    "http://ipc.localhost/plugin:http|fetch",
    "https://ipc.localhost/channel",
    "http://tauri.localhost/index.html",
    "https://asset.localhost/logo.png",
    "http://custom.localhost/data",
    "http://IPC.LOCALHOST./plugin:core|invoke",
    "/src/main.tsx",
    "http://192.168.1.20:1420/@vite/client",
    "not a valid :// url",
    new Request("http://tauri.localhost/chunk.js"),
  ];
  for (const target of nativeTargets) {
    await fakeGlobal.fetch(target);
  }
  expect(tauriCalls).toEqual([]);
  expect(nativeCalls).toHaveLength(nativeTargets.length);

  // Different-port local backend and non-*.localhost domains still route to tauriFetch.
  await fakeGlobal.fetch("http://localhost:8787/.well-known/takos");
  await fakeGlobal.fetch("https://evil.localhost.attacker.example/api");
  expect(tauriCalls.map((c) => c.url)).toEqual([
    "http://localhost:8787/.well-known/takos",
    "https://evil.localhost.attacker.example/api",
  ]);

  // restore() puts exact original fetch back.
  firstInstall.restore();
  expect(fakeGlobal.fetch).toBe(fakeNativeFetch);

  // isTauriRuntime: () => false leaves target.fetch untouched.
  const skipped = installTauriSafeGlobalFetch(simulatedTauriFetch, {
    target: fakeGlobal,
    isTauriRuntime: () => false,
  });
  expect(skipped.installed).toBe(false);
  expect(fakeGlobal.fetch).toBe(fakeNativeFetch);

  // Relative URL without http(s) base (production tauri://localhost or undefined baseHref) routes natively.
  const prodNativeCalls: string[] = [];
  const prodTauriCalls: string[] = [];
  const prodRouted = createTauriRoutedFetch(
    async (input) => {
      prodTauriCalls.push(String(input));
      return Response.json({ ok: true });
    },
    {
      nativeFetch: async (input) => {
        prodNativeCalls.push(String(input));
        return Response.json({ ok: true });
      },
      baseHref: "tauri://localhost/index.html",
    },
  );
  await prodRouted("/assets/app.js");
  await prodRouted("https://host.example/api");
  expect(prodNativeCalls).toEqual(["/assets/app.js"]);
  expect(prodTauriCalls).toEqual(["https://host.example/api"]);

  const noBaseNativeCalls: string[] = [];
  const noBaseRouted = createTauriRoutedFetch(
    async () => {
      throw new Error("should not call tauriFetch for relative URL without base");
    },
    {
      nativeFetch: async (input) => {
        noBaseNativeCalls.push(String(input));
        return Response.json({ ok: true });
      },
      baseHref: () => undefined,
    },
  );
  await noBaseRouted("/relative/path");
  expect(noBaseNativeCalls).toEqual(["/relative/path"]);
});

test("R4 #1 [P0]: doctor requires routed safe global fetch in src/native.ts and rejects bare tauriFetch or unrouted createTauriSafeFetch", () => {
  const runNativeDoctor = (nativeSource: string) => {
    const appDir = mkdtempSync(path.join(tmpdir(), "kit-native-fetch-doctor-"));
    try {
      mkdirSync(path.join(appDir, "src"), { recursive: true });
      writeFileSync(path.join(appDir, "src/native.ts"), nativeSource);
      const result = spawnSync(
        process.execPath,
        [
          doctorScript,
          "--app-dir",
          appDir,
          "--product",
          "fixture",
          "--scheme",
          "fixture",
          "--product-name",
          "Fixture",
          "--dev-port",
          "1440",
        ],
        { encoding: "utf8", timeout: 10_000, env: { ...process.env, PATH: "" } },
      );
      expect(result.error).toBeUndefined();
      return result.stdout;
    } finally {
      rmSync(appDir, { recursive: true, force: true });
    }
  };

  for (const goodNative of [
    `import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { createTauriMobileDefaultProductBridge, detectTauriRuntime, installTauriSafeGlobalFetch } from "@takosjp/mobile-kit";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
// Never use globalThis.fetch = tauriFetch
if (detectTauriRuntime()) {
  installTauriSafeGlobalFetch(tauriFetch);
}
export const b = () => createTauriMobileDefaultProductBridge({ keychainService: "x", clipboard: { writeText } } as never);
`,
    `import { fetch as tauriFetch } from "@tauri-apps/plugin-http";
import { createTauriMobileDefaultProductBridge, createTauriRoutedFetch, detectTauriRuntime } from "@takosjp/mobile-kit";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
if (detectTauriRuntime() && globalThis.fetch !== undefined) {
  globalThis.fetch =
    createTauriRoutedFetch(tauriFetch);
}
export const b = () => createTauriMobileDefaultProductBridge({ keychainService: "x", clipboard: { writeText } } as never);
`,
  ]) {
    const out = runNativeDoctor(goodNative);
    expect(out).toContain(
      "OK native bridge installs routed Tauri safe global fetch",
    );
    expect(out).toContain(
      "OK native bridge does not assign bare tauriFetch or unrouted createTauriSafeFetch to global fetch",
    );
  }

  for (const badNative of [
    `globalThis.fetch = tauriFetch;\n`,
    `globalThis.fetch = createTauriSafeFetch(tauriFetch);\n`,
    `window.fetch = createTauriSafeFetch(tauriFetch);\n`,
    `const safe = createTauriSafeFetch(tauriFetch);\nglobalThis.fetch = safe;\n`,
    `// installTauriSafeGlobalFetch(tauriFetch);\nglobalThis.fetch = tauriFetch;\n`,
    `export const x = 1;\n`,
  ]) {
    const out = runNativeDoctor(badNative);
    expect(out).toContain(
      "FAIL native bridge installs routed Tauri safe global fetch",
    );
  }

  // Even if installTauriSafeGlobalFetch is present, an extra bare globalThis.fetch = tauriFetch MUST still fail!
  const mixedOut = runNativeDoctor(
    `installTauriSafeGlobalFetch(tauriFetch);\nglobalThis.fetch = createTauriSafeFetch(tauriFetch);\n`,
  );
  expect(mixedOut).toContain(
    "FAIL native bridge does not assign bare tauriFetch or unrouted createTauriSafeFetch to global fetch",
  );
});

test("R4 #2 [P1]: push registration generation prevents stale commit overwrite and pusher ownership prevents A->B->A cross-generation DELETE", async () => {
  // Part A: Same-session timed-out token-1 resolves late AFTER token-2 succeeds.
  // token-2 MUST remain active and stale token-1 MUST be unregistered (not committed!).
  let tokenRefreshHandler: ((reg: MobilePushRegistration) => void) | undefined;
  const firstRegGate = deferred();
  const registeredTokens: string[] = [];
  const unregisteredTokens: Array<{ readonly hostUrl: string; readonly token: string }> = [];

  const bridgeA = makeBridge({
    registerPushNotifications: async () => ({
      token: "token-1",
      provider: "apns",
    }),
    onPushTokenRefresh: async (_input, handler) => {
      tokenRefreshHandler = handler;
      return () => {
        tokenRefreshHandler = undefined;
      };
    },
  });

  const ctrlA = createMobileClientController({
    adapter,
    nativeBridge: bridgeA,
    fetch: makeHostFetch(),
    cleanupTimeoutMs: 25,
    registerPush: async ({ registration }) => {
      registeredTokens.push(registration.token);
      if (registration.token === "token-1") {
        await firstRegGate.promise;
      }
    },
    unregisterPush: async ({ session, registration }) => {
      unregisteredTokens.push({
        hostUrl: session.hostUrl,
        token: registration.token,
      });
    },
  });

  await ctrlA.start();
  await ctrlA.connectWithInput("https://a.example");
  await ctrlA.signInWithPassword("pw");
  // Initial registration for token-1 timed out; pushRegistration is still undefined.
  expect(registeredTokens).toEqual(["token-1"]);
  expect(ctrlA.getState().pushRegistration).toBeUndefined();

  // Newer token-2 refreshes and succeeds immediately!
  tokenRefreshHandler?.({ token: "token-2", provider: "apns" });
  for (let i = 0; i < 40 && ctrlA.getState().pushRegistration?.token !== "token-2"; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(ctrlA.getState().pushRegistration?.token).toBe("token-2");

  // Now timed-out token-1 finally resolves late!
  firstRegGate.resolve();
  for (let i = 0; i < 40 && unregisteredTokens.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  // token-2 stays committed; stale token-1 is cleaned up on the host!
  expect(ctrlA.getState().pushRegistration?.token).toBe("token-2");
  expect(unregisteredTokens).toEqual([
    { hostUrl: "https://a.example", token: "token-1" },
  ]);

  // Sign-out deletes token-2 (the active token), NOT token-1!
  await ctrlA.signOut();
  expect(unregisteredTokens).toEqual([
    { hostUrl: "https://a.example", token: "token-1" },
    { hostUrl: "https://a.example", token: "token-2" },
  ]);
  ctrlA.stop();

  // Part B: Switch A -> B -> A while A's FIRST registration of shared token-shared is timed out.
  // When A's first registration resolves late, it MUST NOT DELETE the pusher now owned by A's newer registration!
  const firstAGate = deferred();
  let aRegisterCount = 0;
  const abaUnregisters: Array<{ readonly hostUrl: string; readonly token: string }> = [];
  const bridgeB = makeBridge({
    registerPushNotifications: async () => ({
      token: "token-shared",
      provider: "fcm",
    }),
  });
  const ctrlB = createMobileClientController({
    adapter,
    nativeBridge: bridgeB,
    fetch: makeHostFetch(),
    cleanupTimeoutMs: 25,
    registerPush: async ({ session }) => {
      if (session.hostUrl === "https://a.example") {
        aRegisterCount += 1;
        if (aRegisterCount === 1) {
          await firstAGate.promise;
        }
      }
    },
    unregisterPush: async ({ session, registration }) => {
      abaUnregisters.push({
        hostUrl: session.hostUrl,
        token: registration.token,
      });
    },
  });

  await ctrlB.start();
  await ctrlB.connectWithInput("https://a.example");
  await ctrlB.signInWithPassword("pw"); // A #1 times out!
  expect(aRegisterCount).toBe(1);

  ctrlB.addAccount();
  await ctrlB.connectWithInput("https://b.example");
  await ctrlB.signInWithPassword("pw"); // Switch to B (succeeds)
  const accountA = ctrlB
    .getState()
    .accounts.find((a) => a.hostUrl === "https://a.example")!;

  await ctrlB.switchAccount(accountA.id); // Switch back to A -> A #2 registers token-shared and succeeds!
  expect(aRegisterCount).toBe(2);
  expect(ctrlB.getState().pushRegistration?.token).toBe("token-shared");
  const unregistersBeforeLateResolve = [...abaUnregisters];

  // Now A #1's timed-out host registration resolves late!
  firstAGate.resolve();
  await new Promise((r) => setTimeout(r, 30));

  // Must NOT delete A's shared pusher owned by A #2!
  expect(abaUnregisters).toEqual(unregistersBeforeLateResolve);
  expect(
    abaUnregisters.some((entry) => entry.hostUrl === "https://a.example"),
  ).toBe(false);
  expect(ctrlB.getState().pushRegistration?.token).toBe("token-shared");
  ctrlB.stop();

  // Part C: Timed-out registration resolving after sign-out with NO newer owner DOES unregister.
  const signOutLateGate = deferred();
  const signOutUnregisters: string[] = [];
  const bridgeC = makeBridge({
    registerPushNotifications: async () => ({
      token: "token-orphan",
      provider: "fcm",
    }),
  });
  const ctrlC = createMobileClientController({
    adapter,
    nativeBridge: bridgeC,
    fetch: makeHostFetch(),
    cleanupTimeoutMs: 25,
    registerPush: async () => {
      await signOutLateGate.promise;
    },
    unregisterPush: async ({ registration }) => {
      signOutUnregisters.push(registration.token);
    },
  });
  await ctrlC.start();
  await ctrlC.connectWithInput("https://a.example");
  await ctrlC.signInWithPassword("pw");
  await ctrlC.signOut();
  signOutLateGate.resolve();
  for (let i = 0; i < 40 && signOutUnregisters.length === 0; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(signOutUnregisters).toEqual(["token-orphan"]);
  ctrlC.stop();
});

test("R4 #3 [P2]: cancelAddAccount() and signOut() bump handoffLaunchGeneration and clear persisted handoff nonce during storage persistence", async () => {
  // Part A: cancelAddAccount() while openHostCenter() is persisting handoff nonce.
  const storage = new Map<string, string>();
  const secure = new Map<string, string>();
  const persistStarted = deferred();
  const releasePersist = deferred();
  let capturedNonce = "";

  const bridge = makeBridge({
    storageMap: storage,
    secureMap: secure,
    onStorageSet: async (key, value) => {
      if (key === "takos.mobile.handoff_nonce.takos") {
        capturedNonce = (JSON.parse(value) as { nonce: string }).nonce;
        persistStarted.resolve();
        await releasePersist.promise;
      }
    },
  });

  const controller = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: makeHostFetch(),
  });
  await controller.start();
  await controller.connectWithInput("https://a.example");
  await controller.signInWithPassword("pw");

  controller.addAccount();
  const opening = controller.openHostCenter();
  await persistStarted.promise;
  // User cancels add-account BEFORE storage.set resolves!
  controller.cancelAddAccount();
  releasePersist.resolve();
  await opening;
  // Wait for queued clearPendingHandoffNonce() to settle.
  await new Promise((r) => setTimeout(r, 10));

  expect(bridge.systemOpened).toEqual([]);
  expect(storage.get("takos.mobile.handoff_nonce.takos")).toBeUndefined();
  controller.stop();

  // Cold restart receiving a callback with that cancelled nonce must NOT verify or restore addingAccount!
  const coldBridge = makeBridge({
    storageMap: storage,
    secureMap: secure,
    launchPayload: `takos://connect?host_url=${encodeURIComponent("https://a.example")}&product=takos&handoff_nonce=${capturedNonce}`,
  });
  const coldCtrl = createMobileClientController({
    adapter,
    nativeBridge: coldBridge,
    fetch: makeHostFetch(),
  });
  await coldCtrl.start();
  expect(coldCtrl.getState().addingAccount).toBe(false);
  expect(coldCtrl.getState().roundtripVerified).toBe(false);
  coldCtrl.stop();

  // Part B: signOut() while openHostCenter() is persisting handoff nonce.
  const storage2 = new Map<string, string>();
  const secure2 = new Map<string, string>();
  const persistStarted2 = deferred();
  const releasePersist2 = deferred();
  const bridge2 = makeBridge({
    storageMap: storage2,
    secureMap: secure2,
    onStorageSet: async (key) => {
      if (key === "takos.mobile.handoff_nonce.takos") {
        persistStarted2.resolve();
        await releasePersist2.promise;
      }
    },
  });
  const ctrl2 = createMobileClientController({
    adapter,
    nativeBridge: bridge2,
    fetch: makeHostFetch(),
  });
  await ctrl2.start();
  await ctrl2.connectWithInput("https://a.example");
  await ctrl2.signInWithPassword("pw");

  const opening2 = ctrl2.openHostCenter();
  await persistStarted2.promise;
  const signingOut = ctrl2.signOut();
  releasePersist2.resolve();
  await Promise.all([opening2, signingOut]);

  expect(bridge2.systemOpened).toEqual([]);
  expect(storage2.get("takos.mobile.handoff_nonce.takos")).toBeUndefined();
  ctrl2.stop();
});

test("R4 #4 [P2]: concurrent unlockSession() sets unlockLoading synchronously before checkBiometricAvailable and never clears a newer attempt's unlockLoading", async () => {
  // Part A: Double-tap unlockSession() while checkBiometricAvailable() is pending.
  const bioCheckStarted = deferred();
  const releaseBioCheck = deferred<boolean>();
  let bioCheckCalls = 0;
  let bioAuthCalls = 0;

  const bridgeA = makeBridge({
    biometricAuth: true,
    checkBiometricAvailable: async () => {
      bioCheckCalls += 1;
      bioCheckStarted.resolve();
      return await releaseBioCheck.promise;
    },
    authenticateBiometric: async () => {
      bioAuthCalls += 1;
      return true;
    },
  });
  bridgeA.secureMap.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://a.example",
      product: "takos",
      accessToken: "tok-a",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );

  const ctrlA = createMobileClientController({
    adapter,
    nativeBridge: bridgeA,
    fetch: makeHostFetch(),
    sessionUnlock: { restoreMode: "required" },
  });
  await ctrlA.start();
  expect(ctrlA.getState().lockedSession?.hostUrl).toBe("https://a.example");
  expect(ctrlA.getState().unlockLoading).toBe(false);

  const u1 = ctrlA.unlockSession();
  // unlockLoading MUST be true synchronously BEFORE checkBiometricAvailable resolves!
  expect(ctrlA.getState().unlockLoading).toBe(true);
  const u2 = ctrlA.unlockSession();
  await bioCheckStarted.promise;
  releaseBioCheck.resolve(true);
  await Promise.all([u1, u2]);

  expect(bioCheckCalls).toBe(1);
  expect(bioAuthCalls).toBe(1);
  expect(ctrlA.getState().unlockLoading).toBe(false);
  expect(ctrlA.getState().session?.hostUrl).toBe("https://a.example");
  ctrlA.stop();

  // Part B: Switching locked accounts and starting unlock #2 while unlock #1 is still in flight
  // must NEVER allow unlock #1's finally block to clear unlock #2's unlockLoading!
  const auth1Started = deferred();
  const releaseAuth1 = deferred<boolean>();
  const check2Started = deferred();
  const releaseCheck2 = deferred<boolean>();
  let bioStage = 0;

  const sharedStorage = new Map<string, string>();
  const sharedSecure = new Map<string, string>();
  const seedBridge = makeBridge({
    storageMap: sharedStorage,
    secureMap: sharedSecure,
  });
  const seeder = createMobileClientController({
    adapter,
    nativeBridge: seedBridge,
    fetch: makeHostFetch(),
  });
  await seeder.start();
  await seeder.connectWithInput("https://a.example");
  await seeder.signInWithPassword("pw");
  seeder.addAccount();
  await seeder.connectWithInput("https://b.example");
  await seeder.signInWithPassword("pw");
  const accountA = seeder
    .getState()
    .accounts.find((a) => a.hostUrl === "https://a.example")!;
  seeder.stop();

  const lockedBridge = makeBridge({
    storageMap: sharedStorage,
    secureMap: sharedSecure,
    biometricAuth: true,
    checkBiometricAvailable: async () => {
      bioStage += 1;
      if (bioStage === 1) return true;
      check2Started.resolve();
      return await releaseCheck2.promise;
    },
    authenticateBiometric: async () => {
      if (bioStage === 1) {
        auth1Started.resolve();
        return await releaseAuth1.promise;
      }
      return true;
    },
  });

  const lockedCtrl = createMobileClientController({
    adapter,
    nativeBridge: lockedBridge,
    fetch: makeHostFetch(),
    sessionUnlock: { restoreMode: "required" },
  });
  await lockedCtrl.start();
  expect(lockedCtrl.getState().lockedSession?.hostUrl).toBe("https://b.example");

  const unlockB = lockedCtrl.unlockSession();
  await auth1Started.promise;

  // Switch to locked account A and immediately start unlock A!
  await lockedCtrl.switchAccount(accountA.id);
  const unlockA = lockedCtrl.unlockSession();
  await check2Started.promise;
  expect(lockedCtrl.getState().unlockLoading).toBe(true);

  // Release stale unlock B -> must NOT clear unlock A's unlockLoading!
  releaseAuth1.resolve(true);
  await unlockB;
  expect(lockedCtrl.getState().unlockLoading).toBe(true);
  expect(lockedCtrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
  expect(lockedCtrl.getState().session).toBeUndefined();

  // Now let unlock A complete cleanly!
  releaseCheck2.resolve(true);
  await unlockA;
  expect(lockedCtrl.getState().unlockLoading).toBe(false);
  expect(lockedCtrl.getState().session?.hostUrl).toBe("https://a.example");
  lockedCtrl.stop();
});

test("R4 #5 [P2]: startup deep-link buffering ends right after getLaunchPayload() and discards entries superseded by signOut or manual host selection", async () => {
  // Part A: Live deep link arriving during slow initial discovery dispatches IMMEDIATELY
  // (buffering is NOT held open across async discovery) and aborts slow discovery!
  const slowStarted = deferred();
  const releaseSlow = deferred();
  let slowSignalAborted = false;

  const bridgeA = makeBridge({
    launchPayload: `takos://connect?host_url=${encodeURIComponent("https://slow.example")}&product=takos`,
  });
  const ctrlA = createMobileClientController({
    adapter,
    nativeBridge: bridgeA,
    fetch: makeHostFetch({
      onDiscovery: async (origin, signal) => {
        if (origin === "https://slow.example") {
          signal?.addEventListener("abort", () => {
            slowSignalAborted = true;
          });
          slowStarted.resolve();
          await releaseSlow.promise;
          if (signal?.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
        }
      },
    }),
  });

  const startingA = ctrlA.start();
  await slowStarted.promise;

  // Emit live deep link while slow.example discovery is STILL blocked!
  bridgeA.emitLaunch(
    `takos://connect?host_url=${encodeURIComponent("https://fast.example")}&product=takos`,
  );
  for (
    let i = 0;
    i < 40 && ctrlA.getState().discovery?.hostUrl !== "https://fast.example";
    i += 1
  ) {
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(ctrlA.getState().discovery?.hostUrl).toBe("https://fast.example");
  expect(slowSignalAborted).toBe(true);

  releaseSlow.resolve();
  await startingA;
  expect(ctrlA.getState().discovery?.hostUrl).toBe("https://fast.example");
  ctrlA.stop();

  // Part B: Buffered startup payloads (both initial and pre-signOut live) are discarded after signOut().
  const getLaunchGateB = deferred();
  const releaseGetLaunchB = deferred();
  const discoveredB: string[] = [];
  const bridgeB = makeBridge({
    launchPayload: `takos://connect?host_url=${encodeURIComponent("https://initial-stale.example")}&product=takos`,
    onGetLaunchPayload: async () => {
      getLaunchGateB.resolve();
      await releaseGetLaunchB.promise;
    },
  });
  bridgeB.secureMap.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://signed-in.example",
      product: "takos",
      accessToken: "tok-1",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    }),
  );
  const ctrlB = createMobileClientController({
    adapter,
    nativeBridge: bridgeB,
    fetch: makeHostFetch({
      onDiscovery: (origin) => {
        discoveredB.push(origin);
      },
    }),
  });
  const startingB = ctrlB.start();
  await getLaunchGateB.promise;
  // Buffer a pre-signOut live payload, then sign out before getLaunchPayload resolves.
  bridgeB.emitLaunch(
    `takos://connect?host_url=${encodeURIComponent("https://buffered-pre-signout.example")}&product=takos`,
  );
  await ctrlB.signOut();
  releaseGetLaunchB.resolve();
  await startingB;

  expect(discoveredB).toEqual([]);
  expect(ctrlB.getState().discovery).toBeUndefined();
  ctrlB.stop();

  // Part C: Buffered startup payload is discarded after explicit manual host selection (connectKnownHost).
  const getLaunchGateC = deferred();
  const releaseGetLaunchC = deferred();
  const discoveredC: string[] = [];
  const bridgeC = makeBridge({
    launchPayload: `takos://connect?host_url=${encodeURIComponent("https://stale-cold.example")}&product=takos`,
    onGetLaunchPayload: async () => {
      getLaunchGateC.resolve();
      await releaseGetLaunchC.promise;
    },
  });
  const ctrlC = createMobileClientController({
    adapter,
    nativeBridge: bridgeC,
    fetch: makeHostFetch({
      onDiscovery: (origin) => {
        discoveredC.push(origin);
      },
    }),
  });
  const startingC = ctrlC.start();
  await getLaunchGateC.promise;
  await ctrlC.connectKnownHost("https://manual.example");
  releaseGetLaunchC.resolve();
  await startingC;

  expect(discoveredC).toEqual(["https://manual.example"]);
  expect(ctrlC.getState().discovery?.hostUrl).toBe("https://manual.example");
  ctrlC.stop();
});

test("R4 #6 [P2]: password sign-in increments sessionActivationAttempt so cold-start background refresh for host A cannot revoke host B login", async () => {
  const aRefreshStarted = deferred();
  const releaseARefresh = deferred();
  const bPasswordStarted = deferred();
  const releaseBPassword = deferred();
  const revoked: Array<{ readonly origin: string; readonly token: string }> = [];

  const bridge = makeBridge();
  bridge.secureMap.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://a.example",
      product: "takos",
      oidcIssuer: "https://a.example",
      oidcClientId: "takos-mobile",
      accessToken: "stale-a",
      refreshToken: "refresh-a",
      tokenType: "Bearer",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2026-01-01T00:05:00.000Z",
    }),
  );

  const controller = createMobileClientController({
    adapter,
    nativeBridge: bridge,
    fetch: makeHostFetch({
      onToken: async (origin) => {
        if (origin === "https://a.example") {
          aRefreshStarted.resolve();
          await releaseARefresh.promise;
        }
      },
      onPasswordLogin: async (origin) => {
        if (origin === "https://b.example") {
          bPasswordStarted.resolve();
          await releaseBPassword.promise;
        }
      },
      onLogout: (origin, token) => {
        revoked.push({ origin, token });
      },
    }),
  });

  const starting = controller.start();
  await aRefreshStarted.promise;

  // User connects to host B and submits password login while host A's refresh is still in flight.
  await controller.connectWithInput("https://b.example");
  const pwLogin = controller.signInWithPassword("pw");
  await bPasswordStarted.promise;

  // Host A's cold-start background refresh finishes BEFORE host B's password POST responds!
  releaseARefresh.resolve();
  await new Promise((r) => setTimeout(r, 15));

  // Now host B's password login completes -> MUST activate B and MUST NOT revoke B!
  releaseBPassword.resolve();
  await Promise.all([starting, pwLogin]);

  expect(controller.getState().session?.hostUrl).toBe("https://b.example");
  expect(controller.getState().session?.accessToken).toBe(
    "pw-token-https://b.example",
  );
  expect(revoked).toEqual([]);
  controller.stop();
});

test("R4 #7 [P2]: non-refreshable sessions with expires_in <= 60s use zero expiry skew and are not retired immediately", async () => {
  const baseNow = new Date("2026-10-01T00:00:00.000Z");
  const nowFn = () => baseNow;

  const shortNonRefreshable: MobileSession = {
    hostUrl: "https://a.example",
    product: "takos",
    accessToken: "short-live",
    tokenType: "Bearer",
    createdAt: "2026-10-01T00:00:00.000Z",
    expiresAt: "2026-10-01T00:00:30.000Z", // 30s left, <= 60s skew, NO refreshToken
  };
  const expiredNonRefreshable: MobileSession = {
    ...shortNonRefreshable,
    expiresAt: "2026-10-01T00:00:00.000Z", // expired now
  };
  const shortRefreshable: MobileSession = {
    ...shortNonRefreshable,
    refreshToken: "refresh-1",
  };

  expect(mobileSessionNeedsRefresh(shortNonRefreshable, nowFn)).toBe(false);
  expect(mobileSessionNeedsRefresh(expiredNonRefreshable, nowFn)).toBe(true);
  expect(mobileSessionNeedsRefresh(shortRefreshable, nowFn)).toBe(true);

  const bridge = makeBridge();
  const checked = await ensureFreshMobileSession({
    adapter,
    nativeBridge: bridge,
    session: shortNonRefreshable,
    now: nowFn,
  });
  expect(checked).toBe(shortNonRefreshable);

  // End-to-end controller sign-in with expires_in: 30 and no refresh_token stays active!
  const controller = createMobileClientController({
    adapter,
    nativeBridge: makeBridge(),
    fetch: makeHostFetch({ passwordExpiresIn: 30 }),
  });
  await controller.start();
  await controller.connectWithInput("https://short.example");
  await controller.signInWithPassword("pw");
  expect(controller.getState().session?.hostUrl).toBe("https://short.example");
  expect(controller.getState().session?.accessToken).toBe(
    "pw-token-https://short.example",
  );
  expect(controller.getState().accounts).toHaveLength(1);
  controller.stop();
});

test("R4 #8 [P2]: unread response bodies are cancelled on redirect throws, 404/non-OK discovery returns, wire errors, and revocations", async () => {
  // 1. createMobileApiClient cancels unread 302 redirect body before throwing.
  const apiRedirect = makeTrackedResponse(302, {
    headers: { location: "https://evil.example" },
  });
  const apiClient = createMobileApiClient({
    session: {
      hostUrl: "https://host.example",
      product: "takos",
      accessToken: "tok",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    },
    fetch: async () => apiRedirect.response,
  });
  await expect(apiClient.json("/api/me")).rejects.toThrow(
    "Unexpected redirect response.",
  );
  expect(apiRedirect.wasCancelled()).toBe(true);

  // 2. discoverHost cancels unread 404 body on takosumi well-known and non-OK 503 body before throwing.
  const disc404 = makeTrackedResponse(404);
  const disc503 = makeTrackedResponse(503);
  await expect(
    discoverHost({
      hostUrl: "https://host.example",
      expectedProduct: "takos",
      fetch: async (input) => {
        if (String(input).endsWith("/.well-known/takosumi")) {
          return disc404.response;
        }
        return disc503.response;
      },
    }),
  ).rejects.toThrow("Discovery request failed: 503");
  expect(disc404.wasCancelled()).toBe(true);
  expect(disc503.wasCancelled()).toBe(true);

  // 3. fetchWire & fetchOptionalWire cancel unread error/404 bodies.
  const wire500 = makeTrackedResponse(500);
  const wire404 = makeTrackedResponse(404);
  const dummyDecoder = { document: "test", decode: (v: unknown) => v };
  await expect(
    fetchWire(async () => wire500.response, "https://host.example/x", dummyDecoder),
  ).rejects.toThrow("Discovery request failed: 500");
  expect(wire500.wasCancelled()).toBe(true);
  expect(
    await fetchOptionalWire(
      async () => wire404.response,
      "https://host.example/x",
      dummyDecoder,
    ),
  ).toBeUndefined();
  expect(wire404.wasCancelled()).toBe(true);

  // 4. revokeMobileHostSession & revokeMobileOidcSession cancel unread bodies.
  const hostLogoutOk = makeTrackedResponse(200);
  expect(
    await revokeMobileHostSession({
      session: {
        hostUrl: "https://host.example",
        product: "takos",
        accessToken: "tok",
        tokenType: "Bearer",
        createdAt: "2026-10-01T00:00:00.000Z",
        productEndpoints: { mobileLogout: "/api/logout" },
      },
      fetch: async (_input, init) => {
        expect(init?.redirect).toBe("error");
        expect(init?.maxRedirections).toBe(0);
        return hostLogoutOk.response;
      },
    }),
  ).toBe(true);
  expect(hostLogoutOk.wasCancelled()).toBe(true);

  const oidcRevokeResp = makeTrackedResponse(200);
  expect(
    await revokeMobileOidcSession({
      session: {
        hostUrl: "https://host.example",
        product: "takos",
        oidcIssuer: "https://host.example",
        oidcClientId: "takos-mobile",
        accessToken: "tok",
        tokenType: "Bearer",
        createdAt: "2026-10-01T00:00:00.000Z",
      },
      fetch: async (input) => {
        if (String(input).endsWith("/.well-known/openid-configuration")) {
          return Response.json({
            issuer: "https://host.example",
            authorization_endpoint: "https://host.example/oauth/authorize",
            token_endpoint: "https://host.example/oauth/token",
            revocation_endpoint: "https://host.example/oauth/revoke",
          });
        }
        return oidcRevokeResp.response;
      },
    }),
  ).toBe(true);
  expect(oidcRevokeResp.wasCancelled()).toBe(true);
});

test("R4 Astra follow-up: doctor rejects string-only installer, custom target, TS cast and &&= assignments; routed fetch handles explicit nativeFetch idempotency, // URLs, and stalled body cancel", async () => {
  const runNativeDoctor = (nativeSource: string) => {
    const appDir = mkdtempSync(path.join(tmpdir(), "kit-native-astra-doctor-"));
    try {
      mkdirSync(path.join(appDir, "src"), { recursive: true });
      writeFileSync(path.join(appDir, "src/native.ts"), nativeSource);
      const result = spawnSync(
        process.execPath,
        [
          doctorScript,
          "--app-dir",
          appDir,
          "--product",
          "fixture",
          "--scheme",
          "fixture",
          "--product-name",
          "Fixture",
          "--dev-port",
          "1440",
        ],
        { encoding: "utf8", timeout: 10_000, env: { ...process.env, PATH: "" } },
      );
      expect(result.error).toBeUndefined();
      return result.stdout;
    } finally {
      rmSync(appDir, { recursive: true, force: true });
    }
  };

  // String literal containing installer name must FAIL; string literal containing assignment must NOT cause false failure.
  expect(
    runNativeDoctor(`const help = "installTauriSafeGlobalFetch(tauriFetch)";\n`),
  ).toContain("FAIL native bridge installs routed Tauri safe global fetch");

  expect(
    runNativeDoctor(`installTauriSafeGlobalFetch(tauriFetch, { target: fake });\n`),
  ).toContain("FAIL native bridge installs routed Tauri safe global fetch");

  expect(
    runNativeDoctor(`installTauriSafeGlobalFetch(tauriFetch, { target });\n`),
  ).toContain("FAIL native bridge installs routed Tauri safe global fetch");

  expect(
    runNativeDoctor(
      `installTauriSafeGlobalFetch(tauriFetch, { "target": fake });\n`,
    ),
  ).toContain("FAIL native bridge installs routed Tauri safe global fetch");

  expect(
    runNativeDoctor(
      `installTauriSafeGlobalFetch(tauriFetch, { ["target"]: fake });\n`,
    ),
  ).toContain("FAIL native bridge installs routed Tauri safe global fetch");

  expect(
    runNativeDoctor(
      `const opts = { target: fake }; installTauriSafeGlobalFetch(tauriFetch, opts);\n`,
    ),
  ).toContain("FAIL native bridge installs routed Tauri safe global fetch");

  expect(
    runNativeDoctor(
      `installTauriSafeGlobalFetch(tauriFetch, { ...opts });\n`,
    ),
  ).toContain("FAIL native bridge installs routed Tauri safe global fetch");

  const benignStringLog = runNativeDoctor(
    `installTauriSafeGlobalFetch(tauriFetch); console.info("was globalThis.fetch = tauriFetch"); const keep = (f = globalThis.fetch) => f; Object.assign(globalThis, { sdk: { "fetch": tauriFetch } });\n`,
  );
  expect(benignStringLog).toContain(
    "OK native bridge installs routed Tauri safe global fetch",
  );
  expect(benignStringLog).toContain(
    "OK native bridge does not assign bare tauriFetch or unrouted createTauriSafeFetch to global fetch",
  );

  for (const bypass of [
    `installTauriSafeGlobalFetch(tauriFetch); (globalThis as Window).fetch = tauriFetch;\n`,
    `installTauriSafeGlobalFetch(tauriFetch); (globalThis.fetch) = tauriFetch;\n`,
    `installTauriSafeGlobalFetch(tauriFetch); ((globalThis as Window).fetch) = tauriFetch;\n`,
    `installTauriSafeGlobalFetch(tauriFetch); globalThis.fetch &&= tauriFetch;\n`,
    `installTauriSafeGlobalFetch(tauriFetch); Object.defineProperty(globalThis, "fetch", { value: tauriFetch });\n`,
    `installTauriSafeGlobalFetch(tauriFetch); Reflect.set(globalThis, "fetch", tauriFetch);\n`,
    `installTauriSafeGlobalFetch(tauriFetch); Object.assign(globalThis, { "fetch": tauriFetch });\n`,
    `installTauriSafeGlobalFetch(tauriFetch); Object.assign(globalThis, { sdk: {}, "fetch": tauriFetch });\n`,
  ]) {
    expect(runNativeDoctor(bypass)).toContain(
      "FAIL native bridge does not assign bare tauriFetch or unrouted createTauriSafeFetch to global fetch",
    );
  }

  // Idempotency with explicit nativeFetch + restore.
  const tauriFn = async () => Response.json({ via: "tauri" });
  const nativeFn: FetchLike = async () => Response.json({ via: "native" });
  const target = { fetch: nativeFn };
  const opts = { target, nativeFetch: nativeFn, baseHref: "https://dev.example/" };
  const one = installTauriSafeGlobalFetch(tauriFn, opts);
  const two = installTauriSafeGlobalFetch(tauriFn, opts);
  expect(one.fetch).toBe(two.fetch);
  one.restore();
  expect(target.fetch).toBe(nativeFn);

  // Protocol-relative URL resolves to absolute URL before reaching tauriFetch.
  const pluginUrls: string[] = [];
  const routed = createTauriRoutedFetch(
    async (input) => {
      pluginUrls.push(String(input));
      return Response.json({ ok: true });
    },
    { nativeFetch: nativeFn, baseHref: "https://dev.example/" },
  );
  await routed("//api.example/x");
  expect(pluginUrls).toEqual(["https://api.example/x"]);

  // Stalled ReadableStream.cancel() does not hang redirect throws or OIDC revocation.
  let cancelCalled = false;
  const stalledStream = new ReadableStream({
    cancel() {
      cancelCalled = true;
      return new Promise(() => {});
    },
  });
  const safe = createTauriSafeFetch(
    async () => new Response(stalledStream, { status: 302 }),
  );
  await expect(
    safe("https://host.example/api", { redirect: "error" }),
  ).rejects.toThrow("Unexpected redirect response.");
  expect(cancelCalled).toBe(true);

  const revokeCalls: string[] = [];
  const revoked = await revokeMobileOidcSession({
    session: {
      hostUrl: "https://a.example",
      product: "takos",
      oidcIssuer: "https://a.example",
      oidcClientId: "test",
      accessToken: "acc",
      refreshToken: "ref",
      tokenType: "Bearer",
      createdAt: "2026-10-01T00:00:00.000Z",
    },
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/.well-known/openid-configuration")) {
        return Response.json({
          issuer: url.origin,
          authorization_endpoint: `${url.origin}/a`,
          token_endpoint: `${url.origin}/t`,
          revocation_endpoint: `${url.origin}/r`,
        });
      }
      revokeCalls.push((init?.body as URLSearchParams).get("token_type_hint") ?? "");
      return new Response(
        new ReadableStream({
          cancel() {
            return new Promise(() => {});
          },
        }),
      );
    },
  });
  expect(revoked).toBe(true);
  expect(revokeCalls).toEqual(["refresh_token", "access_token"]);
});

test("R4 Astra follow-up: push ownership handles active retry failure, dual-timeout rejection cleanup, late delete self-heal, transition isolation, retirement, and distinct environments", async () => {
  // 1. Active X + timed-out retry X + immediate failed retry X -> late resolve must NOT delete active X!
  {
    const gate = deferred();
    const enrolled = new Set<string>();
    let n = 0;
    const bridge = makeBridge({
      registerPushNotifications: async () => ({ token: "X", provider: "fcm" }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 15,
      registerPush: async ({ session, registration }) => {
        const call = ++n;
        if (call === 2) await gate.promise;
        if (call === 3) throw new Error("retry failed");
        enrolled.add(`${session.hostUrl}/${registration.token}`);
      },
      unregisterPush: async ({ session, registration }) => {
        enrolled.delete(`${session.hostUrl}/${registration.token}`);
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://a.example");
    await ctrl.signInWithPassword("pw");
    await ctrl.registerPushNotifications(); // #2 times out
    await ctrl.registerPushNotifications(); // #3 fails immediately
    gate.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(ctrl.getState().pushRegistration?.token).toBe("X");
    expect([...enrolled]).toEqual(["https://a.example/X"]);
    ctrl.stop();
  }

  // 2. Two timeouts of X: old resolves first while new is pending, then new rejects -> old X MUST be deleted!
  {
    const gate1 = deferred();
    const gate2 = deferred();
    const enrolled = new Set<string>();
    let n = 0;
    const bridge = makeBridge({
      registerPushNotifications: async () => ({ token: "X", provider: "fcm" }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 15,
      registerPush: async ({ session, registration }) => {
        const call = ++n;
        if (call === 1) await gate1.promise;
        if (call === 2) await gate2.promise;
        enrolled.add(`${session.hostUrl}/${registration.token}`);
      },
      unregisterPush: async ({ session, registration }) => {
        enrolled.delete(`${session.hostUrl}/${registration.token}`);
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://a.example");
    await ctrl.signInWithPassword("pw"); // #1 times out
    await ctrl.registerPushNotifications(); // #2 times out
    gate1.resolve();
    await new Promise((r) => setTimeout(r, 15));
    gate2.reject(new Error("failed"));
    await new Promise((r) => setTimeout(r, 25));
    await ctrl.signOut();
    expect([...enrolled]).toEqual([]);
    ctrl.stop();
  }

  // 3. Timed-out DELETE during X -> Y -> X settles late -> re-registers active X on host!
  {
    const delGate = deferred();
    const enrolled = new Set<string>();
    let token = "X";
    let delCalls = 0;
    const bridge = makeBridge({
      registerPushNotifications: async () => ({ token, provider: "fcm" }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 15,
      registerPush: async ({ session, registration }) => {
        enrolled.add(`${session.hostUrl}/${registration.token}`);
      },
      unregisterPush: async ({ session, registration }) => {
        if (++delCalls === 1) await delGate.promise;
        enrolled.delete(`${session.hostUrl}/${registration.token}`);
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://a.example");
    await ctrl.signInWithPassword("pw");
    token = "Y";
    await ctrl.registerPushNotifications();
    token = "X";
    await ctrl.registerPushNotifications();
    delGate.resolve();
    await new Promise((r) => setTimeout(r, 25));
    expect(ctrl.getState().pushRegistration?.token).toBe("X");
    expect([...enrolled]).toEqual(["https://a.example/X"]);
    ctrl.stop();
  }

  // 4. Manual registerPushNotifications on outgoing A during activation of B is ignored and A/X is unregistered!
  {
    const unlistenStart = deferred();
    const unlistenGate = deferred();
    const enrolled = new Set<string>();
    const bridge = makeBridge({
      registerPushNotifications: async () => ({ token: "X", provider: "fcm" }),
      onPushTokenRefresh: async () => async () => {
        unlistenStart.resolve();
        await unlistenGate.promise;
      },
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 25,
      registerPush: async ({ session, registration }) => {
        enrolled.add(`${session.hostUrl}/${registration.token}`);
      },
      unregisterPush: async ({ session, registration }) => {
        enrolled.delete(`${session.hostUrl}/${registration.token}`);
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://a.example");
    await ctrl.signInWithPassword("pw");
    ctrl.addAccount();
    await ctrl.connectWithInput("https://b.example");
    const signingInB = ctrl.signInWithPassword("pw");
    await unlistenStart.promise;
    await ctrl.registerPushNotifications();
    unlistenGate.resolve();
    await signingInB;
    expect(ctrl.getState().session?.hostUrl).toBe("https://b.example");
    expect([...enrolled]).toEqual(["https://b.example/X"]);
    ctrl.stop();
  }

  // 5. Session retirement (invalid_grant) clears active ownership so late timed-out registration still deletes.
  {
    const gate = deferred();
    let n = 0;
    const ops: string[] = [];
    const bridge = makeBridge({
      registerPushNotifications: async () => ({ token: "X", provider: "fcm" }),
    });
    bridge.secureMap.set(
      mobileSessionStorageKey(adapter),
      JSON.stringify({
        hostUrl: "https://a.example",
        product: "takos",
        oidcIssuer: "https://a.example",
        oidcClientId: "demo",
        accessToken: "tok",
        refreshToken: "ref",
        tokenType: "Bearer",
        createdAt: "2026-10-01T00:00:00.000Z",
      }),
    );
    const hostFetch = makeHostFetch();
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: async (url, init) =>
        String(url).endsWith("/oauth/token")
          ? Response.json({ error: "invalid_grant" }, { status: 400 })
          : hostFetch(url, init),
      cleanupTimeoutMs: 15,
      loadHome: async () => ({}),
      registerPush: async () => {
        if (++n === 1) await gate.promise;
        ops.push("post");
      },
      unregisterPush: async () => {
        ops.push("delete");
      },
    });
    await ctrl.start();
    await ctrl.registerPushNotifications();
    await ctrl.recoverHomeSession(ctrl.getState().session!);
    gate.resolve();
    await new Promise((r) => setTimeout(r, 25));
    expect(ops).toContain("delete");
    ctrl.stop();
  }

  // 6. Distinct environment (sandbox -> production) unregisters old sandbox pusher.
  {
    let env = "sandbox";
    const remote = new Set<string>();
    const bridge = makeBridge({
      registerPushNotifications: async () => ({
        token: "X",
        provider: "apns",
        environment: env,
      }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      registerPush: async ({ registration }) => {
        remote.add(`${registration.environment}/${registration.token}`);
      },
      unregisterPush: async ({ registration }) => {
        remote.delete(`${registration.environment}/${registration.token}`);
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://a.example");
    await ctrl.signInWithPassword("pw");
    env = "production";
    await ctrl.registerPushNotifications();
    await ctrl.signOut();
    expect([...remote]).toEqual([]);
    ctrl.stop();
  }
});

test("R4 Astra follow-up: handoff cancel fails closed on delete error, stop/unlock/switch/startup/password races remain coherent", async () => {
  // 1. cancelAddAccount() with transient storage.delete failure still blocks replay in-session.
  {
    const bridge = makeBridge();
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://a.example");
    await ctrl.signInWithPassword("pw");
    ctrl.addAccount();
    await ctrl.openHostCenter();
    const nonce = new URL(bridge.systemOpened[0]!).searchParams.get(
      "handoff_nonce",
    )!;
    const oldDelete = bridge.storage!.delete;
    let failOnce = true;
    (bridge.storage as { delete: (key: string) => Promise<void> }).delete =
      async (key) => {
        if (key.includes("handoff_nonce") && failOnce) {
          failOnce = false;
          throw new Error("delete failed");
        }
        await oldDelete(key);
      };
    ctrl.cancelAddAccount();
    await new Promise((r) => setTimeout(r, 10));
    await ctrl.handleLaunchPayload(
      `takos://connect?host_url=${encodeURIComponent("https://a.example")}&product=takos&handoff_nonce=${nonce}`,
    );
    expect(ctrl.getState().addingAccount).toBe(false);
    expect(ctrl.getState().roundtripVerified).toBe(false);
    ctrl.stop();
  }

  // 2. stop() + restart while unlockSession() is awaiting checkBiometricAvailable clears unlockLoading.
  {
    const entered = deferred();
    const gate = deferred<boolean>();
    const bridge = makeBridge({
      biometricAuth: true,
      checkBiometricAvailable: async () => {
        entered.resolve();
        return await gate.promise;
      },
    });
    bridge.secureMap.set(
      mobileSessionStorageKey(adapter),
      JSON.stringify({
        hostUrl: "https://a.example",
        product: "takos",
        accessToken: "tok",
        tokenType: "Bearer",
        createdAt: "2026-10-01T00:00:00.000Z",
      }),
    );
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      sessionUnlock: { restoreMode: "required" },
    });
    await ctrl.start();
    const p = ctrl.unlockSession();
    await entered.promise;
    ctrl.stop();
    await ctrl.start();
    gate.resolve(false);
    await p;
    expect(ctrl.getState().unlockLoading).toBe(false);
    ctrl.stop();
  }

  // 3. unlockSession() during locked switchAccount() never activates old account with new activeAccountId.
  {
    const authEntered = deferred();
    const authGate = deferred<boolean>();
    const writeHeld = deferred();
    const writeRelease = deferred();
    let delayWrite = false;
    const bridge = makeBridge({
      biometricAuth: true,
      authenticateBiometric: async () => {
        authEntered.resolve();
        return await authGate.promise;
      },
      onStorageSet: async (key) => {
        if (delayWrite && key.endsWith(".accounts")) {
          writeHeld.resolve();
          await writeRelease.promise;
        }
      },
    });
    const seeder = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
    });
    await seeder.start();
    await seeder.connectWithInput("https://a.example");
    await seeder.signInWithPassword("pw");
    seeder.addAccount();
    await seeder.connectWithInput("https://b.example");
    await seeder.signInWithPassword("pw");
    const accountA = seeder
      .getState()
      .accounts.find((a) => a.hostUrl === "https://a.example")!.id;
    seeder.stop();

    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      sessionUnlock: { restoreMode: "required" },
    });
    await ctrl.start();
    const unlocking = ctrl.unlockSession();
    await authEntered.promise;
    delayWrite = true;
    const switching = ctrl.switchAccount(accountA);
    await writeHeld.promise;
    authGate.resolve(true);
    await new Promise((r) => setTimeout(r, 10));
    writeRelease.resolve();
    await Promise.all([switching, unlocking]);
    expect(ctrl.getState().session).toBeUndefined();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(ctrl.getState().activeAccountId).toBe(accountA);
    ctrl.stop();
  }

  // 4. signOut() during startup checkBiometricAvailable (if-available) does not publish lockedSession.
  {
    const entered = deferred();
    const gate = deferred<boolean>();
    const bridge = makeBridge({
      biometricAuth: true,
      checkBiometricAvailable: async () => {
        entered.resolve();
        return await gate.promise;
      },
    });
    bridge.secureMap.set(
      mobileSessionStorageKey(adapter),
      JSON.stringify({
        hostUrl: "https://a.example",
        product: "takos",
        accessToken: "tok",
        tokenType: "Bearer",
        createdAt: "2026-10-01T00:00:00.000Z",
      }),
    );
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      sessionUnlock: { restoreMode: "if-available" },
    });
    const starting = ctrl.start();
    await entered.promise;
    await ctrl.signOut();
    gate.resolve(true);
    await starting;
    expect(ctrl.getState().lockedSession).toBeUndefined();
    expect(ctrl.getState().accounts).toEqual([]);
    ctrl.stop();
  }

  // 5. Startup route switching to saved account preserves second buffered link & never aborts newer live discovery.
  {
    const getLaunchEntered = deferred();
    const releaseGetLaunch = deferred();
    const storage = new Map<string, string>();
    const secure = new Map<string, string>();
    const seeder = createMobileClientController({
      adapter,
      nativeBridge: makeBridge({ storageMap: storage, secureMap: secure }),
      fetch: makeHostFetch(),
    });
    await seeder.start();
    await seeder.connectWithInput("https://a.example");
    await seeder.signInWithPassword("pw");
    seeder.addAccount();
    await seeder.connectWithInput("https://b.example");
    await seeder.signInWithPassword("pw");
    seeder.stop();

    const bridge = makeBridge({
      storageMap: storage,
      secureMap: secure,
      launchPayload: `takos://open?host_url=${encodeURIComponent("https://a.example")}&path=%2Ffirst`,
      onGetLaunchPayload: async () => {
        getLaunchEntered.resolve();
        await releaseGetLaunch.promise;
      },
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      openHostRoute: async () => {},
    });
    const starting = ctrl.start();
    await getLaunchEntered.promise;
    bridge.emitLaunch(
      `takos://connect?host_url=${encodeURIComponent("https://third.example")}&product=takos`,
    );
    releaseGetLaunch.resolve();
    await starting;
    expect(ctrl.getState().session?.hostUrl).toBe("https://a.example");
    expect(ctrl.getState().discovery?.hostUrl).toBe("https://third.example");
    ctrl.stop();
  }

  // 6. Initial A -> live B -> duplicate live A during settling drops duplicate A; post-signout buffer duplicate runs once.
  {
    const homeRelease = deferred();
    const homeStarted = deferred();
    const discovered: string[] = [];
    const bridge = makeBridge({
      launchPayload: `takos://connect?host_url=${encodeURIComponent("https://a.example")}&product=takos`,
    });
    bridge.secureMap.set(
      mobileSessionStorageKey(adapter),
      JSON.stringify({
        hostUrl: "https://signed.example",
        product: "takos",
        accessToken: "tok",
        tokenType: "Bearer",
        createdAt: "2026-10-01T00:00:00.000Z",
      }),
    );
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch({
        onDiscovery: (origin) => {
          discovered.push(origin);
        },
      }),
      loadHome: async () => {
        homeStarted.resolve();
        await homeRelease.promise;
        return {};
      },
    });
    const starting = ctrl.start();
    await homeStarted.promise;
    for (let i = 0; i < 40 && ctrl.getState().discovery?.hostUrl !== "https://a.example"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    bridge.emitLaunch(
      `takos://connect?host_url=${encodeURIComponent("https://b.example")}&product=takos`,
    );
    for (let i = 0; i < 40 && ctrl.getState().discovery?.hostUrl !== "https://b.example"; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    // Duplicate initial A arrives while startup is still settling!
    bridge.emitLaunch(
      `takos://connect?host_url=${encodeURIComponent("https://a.example")}&product=takos`,
    );
    homeRelease.resolve();
    await starting;
    expect(discovered).toEqual(["https://a.example", "https://b.example"]);
    expect(ctrl.getState().discovery?.hostUrl).toBe("https://b.example");
    ctrl.stop();
  }

  // 7. Password submitted during start() initial read is not revoked by cold-start restoration,
  // and failed password during slow switch keeps storage activeId reconciled with state.session.
  {
    const readEntered = deferred();
    const readRelease = deferred();
    const pwHeld = deferred();
    const pwRelease = deferred();
    const revokes: string[] = [];
    const bridge = makeBridge();
    bridge.secureMap.set(
      mobileSessionStorageKey(adapter),
      JSON.stringify({
        hostUrl: "https://a.example",
        product: "takos",
        oidcIssuer: "https://a.example",
        oidcClientId: "takos-mobile",
        accessToken: "stale",
        refreshToken: "ref",
        tokenType: "Bearer",
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2026-01-01T00:03:00.000Z",
      }),
    );
    const oldGet = bridge.storage!.get;
    let firstRead = true;
    (bridge.storage as { get: (key: string) => Promise<string | undefined> }).get =
      async (key) => {
        if (firstRead) {
          firstRead = false;
          readEntered.resolve();
          await readRelease.promise;
        }
        return await oldGet(key);
      };
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch({
        onPasswordLogin: async () => {
          pwHeld.resolve();
          await pwRelease.promise;
        },
        onLogout: (origin) => {
          revokes.push(origin);
        },
      }),
    });
    const starting = ctrl.start();
    await readEntered.promise;
    await ctrl.connectWithInput("https://b.example");
    const pw = ctrl.signInWithPassword("pw");
    await pwHeld.promise;
    readRelease.resolve();
    await starting;
    pwRelease.resolve();
    await pw;
    expect(ctrl.getState().session?.hostUrl).toBe("https://b.example");
    expect(revokes).toEqual([]);
    ctrl.stop();
  }

  {
    const writeEntered = deferred();
    const writeRelease = deferred();
    let holdAccountsWrite = false;
    const bridge = makeBridge({
      onStorageSet: async (key) => {
        if (holdAccountsWrite && key.endsWith(".accounts")) {
          writeEntered.resolve();
          await writeRelease.promise;
        }
      },
    });
    const seeder = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
    });
    await seeder.start();
    await seeder.connectWithInput("https://a.example");
    await seeder.signInWithPassword("pw");
    seeder.addAccount();
    await seeder.connectWithInput("https://b.example");
    await seeder.signInWithPassword("pw");
    seeder.stop();

    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch({
        onPasswordLogin: () => {
          throw new Error("bad password");
        },
      }),
    });
    await ctrl.start();
    ctrl.addAccount();
    await ctrl.connectWithInput("https://c.example");
    const accountA = ctrl
      .getState()
      .accounts.find((a) => a.hostUrl === "https://a.example")!.id;
    holdAccountsWrite = true;
    const switching = ctrl.switchAccount(accountA);
    await writeEntered.promise;
    await ctrl.signInWithPassword("pw");
    writeRelease.resolve();
    await switching;
    const persisted = JSON.parse(
      bridge.storageMap.get("takosumi.mobile.takos.accounts")!,
    ) as { activeId: string; accounts: Array<{ id: string; hostUrl: string }> };
    const persistedHost = persisted.accounts.find(
      (a) => a.id === persisted.activeId,
    )?.hostUrl;
    expect(ctrl.getState().session?.hostUrl).toBe("https://b.example");
    expect(persistedHost).toBe("https://b.example");
    ctrl.stop();
  }
});

test("R4 Pass 2 [P1]: switch rollback across stop/start does not clobber storage, and failing login during switch cleanup keeps target coherent", async () => {
  // 1. Holding switch B->A storage write across stop()/start() must NOT roll storage back to B.
  {
    const writeCommitted = deferred();
    const releaseWrite = deferred();
    let holdAccountsWrite = false;
    const bridge = makeBridge({
      biometricAuth: true,
      checkBiometricAvailable: async () => true,
      authenticateBiometric: async () => true,
      onStorageSet: async (key, value) => {
        if (holdAccountsWrite && key.endsWith(".accounts")) {
          // Simulate storage persisting A before the outer promise settles.
          bridge.storageMap.set(key, value);
          writeCommitted.resolve();
          await releaseWrite.promise;
        }
      },
    });
    const seeder = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
    });
    await seeder.start();
    await seeder.connectWithInput("https://a.example");
    await seeder.signInWithPassword("pw");
    seeder.addAccount();
    await seeder.connectWithInput("https://b.example");
    await seeder.signInWithPassword("pw");
    const accountA = seeder
      .getState()
      .accounts.find((a) => a.hostUrl === "https://a.example")!.id;
    seeder.stop();

    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      sessionUnlock: { restoreMode: "required" },
    });
    await ctrl.start();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://b.example");
    holdAccountsWrite = true;
    const switching = ctrl.switchAccount(accountA);
    await writeCommitted.promise;
    ctrl.stop();
    holdAccountsWrite = false;
    const restarted = ctrl.start();
    releaseWrite.resolve();
    await Promise.all([restarted, switching]);
    await new Promise((r) => setTimeout(r, 10));
    await ctrl.unlockSession();
    expect(ctrl.getState().session?.hostUrl).toBe("https://a.example");
    expect(ctrl.getState().activeAccountId).toBe(accountA);
    const persisted = JSON.parse(
      bridge.storageMap.get("takosumi.mobile.takos.accounts")!,
    ) as { activeId: string };
    expect(persisted.activeId).toBe(accountA);
    ctrl.stop();
  }

  // 2. Failing password login C during switch B->A outgoing push-listener cleanup
  //    leaves A coherently committed and healthy for refreshHome + registerPushNotifications.
  {
    const unlistenPaused = deferred();
    const unlistenRelease = deferred();
    let holdUnlisten = false;
    let homeLoads = 0;
    const registeredHosts: string[] = [];
    const base = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "tok-coherent",
      }),
    });
    const bridge: NativeBridge = {
      ...base,
      onPushNotificationReceived: async () => async () => {
        if (!holdUnlisten) return;
        holdUnlisten = false;
        unlistenPaused.resolve();
        await unlistenRelease.promise;
      },
    };
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch({
        onPasswordLogin: (origin) => {
          if (origin === "https://c.example") {
            throw new Error("wrong password");
          }
        },
      }),
      loadHome: async (session) => {
        homeLoads += 1;
        return { host: session.hostUrl };
      },
      registerPush: async ({ session }) => {
        registeredHosts.push(session.hostUrl);
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://a.example");
    await ctrl.signInWithPassword("pw");
    ctrl.addAccount();
    await ctrl.connectWithInput("https://b.example");
    await ctrl.signInWithPassword("pw");
    const accountA = ctrl
      .getState()
      .accounts.find((a) => a.hostUrl === "https://a.example")!.id;
    ctrl.addAccount();
    await ctrl.connectWithInput("https://c.example");

    holdUnlisten = true;
    const switching = ctrl.switchAccount(accountA);
    await unlistenPaused.promise;
    await ctrl.signInWithPassword("bad-pw");
    unlistenRelease.resolve();
    await switching;

    expect(ctrl.getState().session?.hostUrl).toBe("https://a.example");
    expect(ctrl.getState().activeAccountId).toBe(accountA);
    const persisted = JSON.parse(
      base.storageMap.get("takosumi.mobile.takos.accounts")!,
    ) as { activeId: string };
    expect(persisted.activeId).toBe(accountA);

    const loadsBefore = homeLoads;
    await ctrl.refreshHome();
    expect(homeLoads).toBe(loadsBefore + 1);
    const regsBefore = registeredHosts.length;
    await ctrl.registerPushNotifications();
    expect(registeredHosts.length).toBe(regsBefore + 1);
    expect(registeredHosts.at(-1)).toBe("https://a.example");
    ctrl.stop();
  }
});

test("R4 Pass 2 [P1/P2]: push repair covers pending timed-out owners, tracks corrective repair cleanup on sign-out, and ignores retired timed-out siblings", async () => {
  // 3. X->Y->X: timed-out 2nd X reg with old DELETE settling before 2nd X response
  //    re-applies registration before reporting pushReadyStatus so X is registered remotely.
  {
    const oldDeleteStarted = deferred();
    const releaseOldDelete = deferred();
    const secondXRegStarted = deferred();
    const releaseSecondXReg = deferred();
    let xRegCalls = 0;
    let remoteRegisteredX = false;
    const bridge = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "shared-tok",
      }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 25,
      registerPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          xRegCalls += 1;
          remoteRegisteredX = true;
          if (xRegCalls === 2) {
            secondXRegStarted.resolve();
            await releaseSecondXReg.promise;
          }
        }
      },
      unregisterPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          oldDeleteStarted.resolve();
          await releaseOldDelete.promise;
          remoteRegisteredX = false;
        }
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://x.example");
    await ctrl.signInWithPassword("pw");
    expect(remoteRegisteredX).toBe(true);
    const idX = ctrl
      .getState()
      .accounts.find((a) => a.hostUrl === "https://x.example")!.id;
    ctrl.addAccount();
    await ctrl.connectWithInput("https://y.example");
    await ctrl.signInWithPassword("pw");
    await oldDeleteStarted.promise;

    // Switch back to X; 2nd X reg reaches host and times out.
    await ctrl.switchAccount(idX);
    await secondXRegStarted.promise;
    expect(xRegCalls).toBe(2);

    // Old DELETE settles BEFORE 2nd X reg returns, wiping remote X.
    releaseOldDelete.resolve();
    await new Promise((r) => setTimeout(r, 15));
    expect(remoteRegisteredX).toBe(false);

    // Now 2nd X reg response returns -> must re-apply (call #3) before ready!
    releaseSecondXReg.resolve();
    await new Promise((r) => setTimeout(r, 40));
    expect(xRegCalls).toBe(3);
    expect(remoteRegisteredX).toBe(true);
    expect(ctrl.getState().pushRegistration?.token).toBe("shared-tok");
    ctrl.stop();
  }

  // 4. Corrective registration triggered by late DELETE times out -> sign out -> late resolve cleans up remotely.
  {
    const oldDeleteStarted = deferred();
    const releaseOldDelete = deferred();
    const repairStarted = deferred();
    const releaseRepair = deferred();
    let xRegCalls = 0;
    let remoteRegisteredX = false;
    const bridge = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "repair-tok",
      }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 25,
      registerPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          xRegCalls += 1;
          if (xRegCalls === 3) {
            repairStarted.resolve();
            await releaseRepair.promise;
          }
          remoteRegisteredX = true;
        }
      },
      unregisterPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          if (xRegCalls === 1) {
            oldDeleteStarted.resolve();
            await releaseOldDelete.promise;
          }
          remoteRegisteredX = false;
        }
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://x.example");
    await ctrl.signInWithPassword("pw");
    const idX = ctrl
      .getState()
      .accounts.find((a) => a.hostUrl === "https://x.example")!.id;
    ctrl.addAccount();
    await ctrl.connectWithInput("https://y.example");
    await ctrl.signInWithPassword("pw");
    await oldDeleteStarted.promise;

    // Switch back to X and commit 2nd X reg synchronously.
    await ctrl.switchAccount(idX);
    expect(xRegCalls).toBe(2);
    expect(ctrl.getState().pushRegistration?.token).toBe("repair-tok");

    // Old DELETE settles -> triggers corrective repair (#3) which stalls past timeout.
    releaseOldDelete.resolve();
    await repairStarted.promise;
    await new Promise((r) => setTimeout(r, 40));

    // Sign out while corrective repair is still timed-out in flight.
    await ctrl.signOut();
    expect(remoteRegisteredX).toBe(false);

    // Corrective repair completes late -> MUST unregister X remotely!
    releaseRepair.resolve();
    await new Promise((r) => setTimeout(r, 40));
    expect(remoteRegisteredX).toBe(false);
    ctrl.stop();
  }

  // 5. Two timed-out registrations for X -> sign out -> only 1st completes -> retired 2nd does NOT block cleanup.
  {
    const firstRegRelease = deferred();
    const secondRegNeverResolves = deferred();
    let regCalls = 0;
    const unregTokens: string[] = [];
    const bridge = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "two-timeout-tok",
      }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 20,
      registerPush: async () => {
        regCalls += 1;
        if (regCalls === 1) {
          await firstRegRelease.promise;
        } else {
          await secondRegNeverResolves.promise;
        }
      },
      unregisterPush: async ({ registration }) => {
        unregTokens.push(registration.token);
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://x.example");
    await ctrl.signInWithPassword("pw");
    // 1st timed out during activateSession; trigger 2nd which also times out.
    await ctrl.registerPushNotifications();
    expect(regCalls).toBe(2);
    await ctrl.signOut();
    expect(unregTokens).toEqual([]);

    // Resolve ONLY the 1st registration; retired 2nd never resolves.
    firstRegRelease.resolve();
    await new Promise((r) => setTimeout(r, 40));
    expect(unregTokens).toEqual(["two-timeout-tok"]);
    ctrl.stop();
  }
});

test("R4 Pass 2 [P2]: startup buffering disables on biometric sign-out, preserves fresh dedupe markers, and protects handoffs across cold starts and replacement controllers", async () => {
  // 6. Signing out during startup biometric availability check (both true & false)
  //    must NOT leave startup deep-link buffering stuck enabled.
  for (const biometricAvailable of [true, false]) {
    const bioEntered = deferred();
    const bioRelease = deferred();
    let emitLaunch: ((payload: string) => void) | undefined;
    const base = makeBridge({
      biometricAuth: true,
      checkBiometricAvailable: async () => biometricAvailable,
    });
    const seeder = createMobileClientController({
      adapter,
      nativeBridge: base,
      fetch: makeHostFetch(),
    });
    await seeder.start();
    await seeder.connectWithInput("https://a.example");
    await seeder.signInWithPassword("pw");
    seeder.stop();

    const bridge: NativeBridge = {
      ...base,
      checkBiometricAvailable: async () => {
        bioEntered.resolve();
        await bioRelease.promise;
        return biometricAvailable;
      },
      onLaunchPayload: async (listener) => {
        emitLaunch = listener;
        return () => {
          emitLaunch = undefined;
        };
      },
    };
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      sessionUnlock: { restoreMode: "if-available" },
    });
    const starting = ctrl.start();
    await bioEntered.promise;
    await ctrl.signOut();
    bioRelease.resolve();
    await starting;

    emitLaunch?.(
      "takos://connect?host_url=https%3A%2F%2Flive.example&product=takos",
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(ctrl.getState().discovery?.hostUrl).toBe("https://live.example");
    ctrl.stop();
  }

  // 7. Discarding stale initial payload A must NOT clear fresh buffered A's dedupe marker.
  {
    const launchEntered = deferred();
    const releaseLaunch = deferred();
    const homeSettling = deferred();
    let emitLaunch: ((payload: string) => void) | undefined;
    const payloadA =
      "takos://connect?host_url=https%3A%2F%2Fa.example&product=takos";
    const payloadB =
      "takos://connect?host_url=https%3A%2F%2Fb.example&product=takos";
    const base = makeBridge();
    const seeder = createMobileClientController({
      adapter,
      nativeBridge: base,
      fetch: makeHostFetch(),
    });
    await seeder.start();
    await seeder.connectWithInput("https://saved.example");
    await seeder.signInWithPassword("pw");
    seeder.stop();

    const bridge: NativeBridge = {
      ...base,
      getLaunchPayload: async () => {
        launchEntered.resolve();
        await releaseLaunch.promise;
        return payloadA;
      },
      onLaunchPayload: async (listener) => {
        emitLaunch = listener;
        return () => {
          emitLaunch = undefined;
        };
      },
    };
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      loadHome: async () => {
        await homeSettling.promise;
        return { ok: true };
      },
    });
    const starting = ctrl.start();
    await launchEntered.promise;
    // Manually select another host -> bumps externalConnectionEpoch, making initial A stale.
    await ctrl.connectWithInput("https://manual.example");
    // Fresh A arrives while buffering -> tagged with new externalConnectionEpoch.
    emitLaunch?.(payloadA);
    // Release stale initial A -> discarded, then fresh A is processed.
    releaseLaunch.resolve();
    await new Promise((r) => setTimeout(r, 30));
    expect(ctrl.getState().discovery?.hostUrl).toBe("https://a.example");

    // While startup settling (homeSettling still pending), live B arrives, then duplicate A!
    emitLaunch?.(payloadB);
    await new Promise((r) => setTimeout(r, 30));
    expect(ctrl.getState().discovery?.hostUrl).toBe("https://b.example");
    emitLaunch?.(payloadA);
    await new Promise((r) => setTimeout(r, 30));
    // Duplicate A MUST be dropped so B stays active!
    expect(ctrl.getState().discovery?.hostUrl).toBe("https://b.example");

    homeSettling.resolve();
    await starting;
    ctrl.stop();
  }

  // 8. Cancel add-account with transient storage.delete failure -> cold-start rejects cancelled callback.
  {
    const base = makeBridge();
    let failDeleteOnce = true;
    const bridge1: NativeBridge = {
      ...base,
      storage: {
        kind: "device-persistent",
        get: (key) => base.storage!.get(key),
        set: (key, value) => base.storage!.set(key, value),
        delete: async (key) => {
          if (key.includes("handoff_nonce") && failDeleteOnce) {
            failDeleteOnce = false;
            throw new Error("transient delete failure");
          }
          await base.storage!.delete(key);
        },
      },
    };
    const ctrl1 = createMobileClientController({
      adapter,
      nativeBridge: bridge1,
      fetch: makeHostFetch(),
    });
    await ctrl1.start();
    await ctrl1.connectWithInput("https://a.example");
    await ctrl1.signInWithPassword("pw");
    ctrl1.addAccount();
    await ctrl1.openHostCenter();
    const cancelledNonce = new URL(base.systemOpened[0]!).searchParams.get(
      "handoff_nonce",
    )!;
    ctrl1.cancelAddAccount();
    await new Promise((r) => setTimeout(r, 20));
    ctrl1.stop();

    // Cold-start replacement controller with the cancelled callback carrying cancelledNonce.
    const coldCallback = `takos://connect?host_url=${encodeURIComponent("https://b.example")}&product=takos&handoff_nonce=${cancelledNonce}`;
    const ctrl2 = createMobileClientController({
      adapter,
      nativeBridge: {
        ...base,
        getLaunchPayload: async () => coldCallback,
      },
      fetch: makeHostFetch(),
    });
    await ctrl2.start();
    expect(ctrl2.getState().addingAccount).toBe(false);
    expect(ctrl2.getState().roundtripVerified).toBe(false);
    ctrl2.stop();
  }

  // 9. Stalled cleanup on cancelled/stopped old controller must NOT delete a replacement controller's fresh nonce.
  {
    const base = makeBridge();
    const firstDeleteEntered = deferred();
    const releaseFirstDelete = deferred();
    let deleteCount = 0;
    const sharedStorage = {
      kind: "device-persistent" as const,
      get: (key: string) => base.storage!.get(key),
      set: (key: string, value: string) => base.storage!.set(key, value),
      delete: async (key: string) => {
        if (key.includes("handoff_nonce")) {
          deleteCount += 1;
          if (deleteCount === 1) {
            // Complete the first delete, then pause before releasing the queue
            // so cancelAddAccount()'s queued cleanup executes after newCtrl saves.
            await base.storage!.delete(key);
            firstDeleteEntered.resolve();
            await releaseFirstDelete.promise;
            return;
          }
        }
        await base.storage!.delete(key);
      },
    };
    const oldBridge: NativeBridge = {
      ...base,
      storage: sharedStorage,
      openSystemUrl: async () => {
        throw new Error("browser launch failed");
      },
    };
    const oldCtrl = createMobileClientController({
      adapter,
      nativeBridge: oldBridge,
      fetch: makeHostFetch(),
    });
    const failedOpen = oldCtrl.openHostCenter().catch(() => undefined);
    await firstDeleteEntered.promise;
    // Queue another cancel cleanup on oldCtrl behind stalled delete, then stop oldCtrl.
    oldCtrl.cancelAddAccount();
    oldCtrl.stop();

    // Replacement controller sharing storage saves a fresh handoff nonce.
    const freshBridge: NativeBridge = {
      ...base,
      storage: sharedStorage,
    };
    const newCtrl = createMobileClientController({
      adapter,
      nativeBridge: freshBridge,
      fetch: makeHostFetch(),
    });
    await newCtrl.openHostCenter();
    const freshNonce = new URL(base.systemOpened.at(-1)!).searchParams.get(
      "handoff_nonce",
    )!;

    // Release old controller's stalled cleanup -> queued cancel cleanup MUST NOT delete freshNonce!
    releaseFirstDelete.resolve();
    await failedOpen;
    await new Promise((r) => setTimeout(r, 20));

    await newCtrl.handleLaunchPayload(
      `takos://connect?host_url=${encodeURIComponent("https://fresh.example")}&product=takos&handoff_nonce=${freshNonce}`,
    );
    expect(newCtrl.getState().discovery?.hostUrl).toBe("https://fresh.example");
    expect(newCtrl.getState().roundtripVerified).toBe(true);
    newCtrl.stop();
  }
});

test("R4 Pass 3 [P1]: addAccount password login clears addingAccount/signInLoading, paused rollback loadAccountList respects stop/start, and switchAccount(B) during login A cleanup stays coherent", async () => {
  // 1. Successful password login after addAccount() must clear BOTH addingAccount and signInLoading.
  {
    const bridge = makeBridge();
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://a.example");
    await ctrl.signInWithPassword("pw");
    expect(ctrl.getState().signInLoading).toBe(false);
    expect(ctrl.getState().addingAccount).toBe(false);

    ctrl.addAccount();
    expect(ctrl.getState().addingAccount).toBe(true);
    await ctrl.connectWithInput("https://b.example");
    await ctrl.signInWithPassword("pw");
    expect(ctrl.getState().session?.hostUrl).toBe("https://b.example");
    expect(ctrl.getState().signInLoading).toBe(false);
    expect(ctrl.getState().addingAccount).toBe(false);
    ctrl.stop();
  }

  // 2. Superseded switch rollback paused inside loadAccountList() must abort after stop()/start().
  {
    const writePaused = deferred();
    const releaseWrite = deferred();
    const rollbackReadPaused = deferred();
    const releaseRollbackRead = deferred();
    const bioPaused = deferred();
    let holdWrite = false;
    let holdNextAccountsRead = false;
    const base = makeBridge({
      biometricAuth: true,
      checkBiometricAvailable: async () => true,
      authenticateBiometric: async () => {
        await bioPaused.promise;
        return true;
      },
      onStorageSet: async (key) => {
        if (holdWrite && key.endsWith(".accounts")) {
          holdWrite = false;
          writePaused.resolve();
          await releaseWrite.promise;
        }
      },
    });
    const seeder = createMobileClientController({
      adapter,
      nativeBridge: base,
      fetch: makeHostFetch(),
    });
    await seeder.start();
    await seeder.connectWithInput("https://a.example");
    await seeder.signInWithPassword("pw");
    const idA = seeder.getState().activeAccountId!;
    seeder.addAccount();
    await seeder.connectWithInput("https://b.example");
    await seeder.signInWithPassword("pw");
    seeder.stop();

    const bridge: NativeBridge = {
      ...base,
      storage: {
        kind: "device-persistent",
        async get(key) {
          if (holdNextAccountsRead && key.endsWith(".accounts")) {
            holdNextAccountsRead = false;
            rollbackReadPaused.resolve();
            await releaseRollbackRead.promise;
          }
          return await base.storage!.get(key);
        },
        set: (key, value) => base.storage!.set(key, value),
        delete: (key) => base.storage!.delete(key),
      },
    };
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      sessionUnlock: { restoreMode: "required" },
    });
    await ctrl.start();
    holdWrite = true;
    const sw = ctrl.switchAccount(idA);
    await writePaused.promise;
    // Trigger unlockSession() to supersede switchAccount(idA) on sessionActivationAttempt
    // so switchAccount enters its rollback path and pauses inside loadAccountList().
    const unlock = ctrl.unlockSession();
    holdNextAccountsRead = true;
    releaseWrite.resolve();
    await rollbackReadPaused.promise;

    // Now stop() and start() while rollback is paused inside loadAccountList().
    ctrl.stop();
    const restarted = ctrl.start();
    await new Promise((r) => setTimeout(r, 10));
    releaseRollbackRead.resolve();
    bioPaused.resolve();
    await Promise.all([restarted, sw, unlock]);

    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://a.example");
    expect(ctrl.getState().activeAccountId).toBe(idA);
    const persisted = JSON.parse(
      base.storageMap.get("takosumi.mobile.takos.accounts")!,
    ) as { activeId: string };
    expect(persisted.activeId).toBe(idA);
    ctrl.stop();
  }

  // 3. Calling switchAccount(B) while password login A is stalled in outgoing B's listener cleanup
  //    must NOT take the same-account fast path and split visible session A from activeAccountId B.
  {
    const unlistenPaused = deferred();
    const unlistenRelease = deferred();
    let holdUnlisten = false;
    const base = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "tok-split-check",
      }),
    });
    const bridge: NativeBridge = {
      ...base,
      onPushNotificationReceived: async () => async () => {
        if (!holdUnlisten) return;
        holdUnlisten = false;
        unlistenPaused.resolve();
        await unlistenRelease.promise;
      },
    };
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      registerPush: async () => {},
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://b.example");
    await ctrl.signInWithPassword("pw");
    const idB = ctrl.getState().activeAccountId!;
    ctrl.addAccount();
    await ctrl.connectWithInput("https://a.example");

    holdUnlisten = true;
    const loginA = ctrl.signInWithPassword("pw");
    await unlistenPaused.promise;
    const swB = ctrl.switchAccount(idB);
    unlistenRelease.resolve();
    await Promise.all([loginA, swB]);

    expect(ctrl.getState().session?.hostUrl).toBe("https://b.example");
    expect(ctrl.getState().activeAccountId).toBe(idB);
    const persisted = JSON.parse(
      base.storageMap.get("takosumi.mobile.takos.accounts")!,
    ) as { activeId: string };
    expect(persisted.activeId).toBe(idB);
    ctrl.stop();
  }
});

test("R4 Pass 3 [P1/P2]: push ownership protects rotated token Z, preserves newer committed owner on repair failure, flushes on invalid_grant, heals failed retry, clears stalled repair ready state, and ignores rejected DELETE", async () => {
  // 4. After X->Y->X, timed-out rotated token Z must NOT have its generation stolen by old DELETE X.
  {
    const oldDelStarted = deferred();
    const releaseOldDel = deferred();
    const zRegStarted = deferred();
    const releaseZReg = deferred();
    let nextToken = "tok-X";
    const remote = new Set<string>();
    const bridge = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: nextToken,
      }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 25,
      registerPush: async ({ session, registration }) => {
        if (registration.token === "tok-Z") {
          zRegStarted.resolve();
          await releaseZReg.promise;
        }
        remote.add(`${session.hostUrl}:${registration.token}`);
      },
      unregisterPush: async ({ session, registration }) => {
        if (
          session.hostUrl === "https://x.example" &&
          registration.token === "tok-X"
        ) {
          oldDelStarted.resolve();
          await releaseOldDel.promise;
        }
        remote.delete(`${session.hostUrl}:${registration.token}`);
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://x.example");
    await ctrl.signInWithPassword("pw");
    const idX = ctrl.getState().activeAccountId!;
    ctrl.addAccount();
    await ctrl.connectWithInput("https://y.example");
    await ctrl.signInWithPassword("pw");
    await oldDelStarted.promise;
    await ctrl.switchAccount(idX);
    expect(ctrl.getState().pushRegistration?.token).toBe("tok-X");

    // Start rotated token Z which times out.
    nextToken = "tok-Z";
    await ctrl.registerPushNotifications();
    await zRegStarted.promise;

    // Old DELETE X settles -> must NOT steal Z's generation!
    releaseOldDel.resolve();
    await new Promise((r) => setTimeout(r, 20));

    // Z now completes -> MUST commit and stay active remotely!
    releaseZReg.resolve();
    await new Promise((r) => setTimeout(r, 40));
    expect(ctrl.getState().pushRegistration?.token).toBe("tok-Z");
    expect(remote.has("https://x.example:tok-Z")).toBe(true);
    expect(remote.has("https://x.example:tok-X")).toBe(false);
    ctrl.stop();
  }

  // 5. Rejecting a timed-out corrective repair must NOT clear a newer committed registration's ownership.
  {
    const oldDelStarted = deferred();
    const releaseOldDel = deferred();
    const repairStarted = deferred();
    const rejectRepair = deferred();
    const secondRetryStarted = deferred();
    const releaseSecondRetry = deferred();
    let xCalls = 0;
    const remote = new Set<string>();
    const bridge = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "tok-order",
      }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 20,
      registerPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          xCalls += 1;
          if (xCalls === 3) {
            repairStarted.resolve();
            await rejectRepair.promise;
            throw new Error("repair failed");
          }
          if (xCalls === 4) {
            secondRetryStarted.resolve();
            await releaseSecondRetry.promise;
          }
          remote.add("X");
        }
      },
      unregisterPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          if (xCalls === 1) {
            oldDelStarted.resolve();
            await releaseOldDel.promise;
          }
          remote.delete("X");
        }
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://x.example");
    await ctrl.signInWithPassword("pw");
    const idX = ctrl.getState().activeAccountId!;
    ctrl.addAccount();
    await ctrl.connectWithInput("https://y.example");
    await ctrl.signInWithPassword("pw");
    await oldDelStarted.promise;
    await ctrl.switchAccount(idX);

    // Trigger corrective repair (#3) which stalls past timeout.
    releaseOldDel.resolve();
    await repairStarted.promise;
    await new Promise((r) => setTimeout(r, 35));

    // Trigger #4 (times out), then #5 (succeeds synchronously!).
    await ctrl.registerPushNotifications();
    await secondRetryStarted.promise;
    await ctrl.registerPushNotifications();
    expect(xCalls).toBe(5);
    expect(ctrl.getState().pushRegistration?.token).toBe("tok-order");
    expect(remote.has("X")).toBe(true);

    // Reject old corrective repair #3, then resolve stale #4 -> #5 MUST remain owned & registered!
    rejectRepair.resolve();
    await new Promise((r) => setTimeout(r, 20));
    releaseSecondRetry.resolve();
    await new Promise((r) => setTimeout(r, 35));
    expect(ctrl.getState().pushRegistration?.token).toBe("tok-order");
    expect(remote.has("X")).toBe(true);
    ctrl.stop();
  }

  // 6. Retiring session via invalid_grant flushes deferred successful registration even if 2nd hangs.
  {
    const firstRelease = deferred();
    const secondHung = deferred();
    let regCalls = 0;
    const deleted: string[] = [];
    const bridge = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "tok-invalid-grant",
      }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch({
        onToken: () => {
          throw new Error("should not call default token");
        },
      }),
      cleanupTimeoutMs: 20,
      registerPush: async () => {
        regCalls += 1;
        if (regCalls === 1) await firstRelease.promise;
        else await secondHung.promise;
      },
      unregisterPush: async ({ registration }) => {
        deleted.push(registration.token);
      },
      loadHome: async () => {
        const err = Object.assign(new Error("invalid_grant"), {
          status: 401,
          code: "invalid_grant",
        });
        throw err;
      },
    });
    // Seed an OIDC-style refreshable session directly so refresh triggers invalid_grant.
    const expiredSession: MobileSession = {
      hostUrl: "https://x.example",
      product: "takos",
      oidcIssuer: "https://x.example",
      oidcClientId: "takos-mobile",
      accessToken: "acc-1",
      refreshToken: "ref-1",
      tokenType: "Bearer",
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
    };
    const invalidGrantFetch: FetchLike = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer: url.origin,
          authorization_endpoint: `${url.origin}/authorize`,
          token_endpoint: `${url.origin}/token`,
        });
      }
      if (url.pathname === "/token") {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return makeHostFetch()(input);
    };
    const igCtrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: invalidGrantFetch,
      cleanupTimeoutMs: 20,
      registerPush: async () => {
        regCalls += 1;
        if (regCalls === 1) await firstRelease.promise;
        else await secondHung.promise;
      },
      unregisterPush: async ({ registration }) => {
        deleted.push(registration.token);
      },
      loadHome: async () => ({ ok: true }),
    });
    await igCtrl.start();
    // Persist and restore the refreshable session via switch/direct save.
    const { saveMobileAccountSessionWithEviction } = await import(
      "../../src/accounts.ts"
    );
    await saveMobileAccountSessionWithEviction({
      adapter,
      nativeBridge: bridge,
      session: expiredSession,
    });
    igCtrl.stop();
    await igCtrl.start();
    // 1st reg timed out in start(); trigger 2nd reg which stays hung.
    await igCtrl.registerPushNotifications();
    expect(regCalls).toBe(2);
    // Resolve 1st while 2nd is still pending -> deferred!
    firstRelease.resolve();
    await new Promise((r) => setTimeout(r, 30));
    expect(deleted).toEqual([]);

    // Force session recovery -> hits /token 400 invalid_grant -> retires session & flushes deferred!
    await igCtrl.recoverHomeSession(igCtrl.getState().session!);
    await new Promise((r) => setTimeout(r, 30));
    expect(igCtrl.getState().session).toBeUndefined();
    expect(deleted).toEqual(["tok-invalid-grant"]);
    igCtrl.stop();
    ctrl.stop();
  }

  // 7. Timed-out retry marked for reapply that rejects still heals committed X.
  {
    const oldDelStarted = deferred();
    const releaseOldDel = deferred();
    const retryStarted = deferred();
    const releaseRetry = deferred();
    let xCalls = 0;
    let remoteX = false;
    const bridge = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "tok-retry-heal",
      }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 20,
      registerPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          xCalls += 1;
          if (xCalls === 3) {
            retryStarted.resolve();
            await releaseRetry.promise;
            throw new Error("retry network error");
          }
          remoteX = true;
        }
      },
      unregisterPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          oldDelStarted.resolve();
          await releaseOldDel.promise;
          remoteX = false;
        }
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://x.example");
    await ctrl.signInWithPassword("pw");
    const idX = ctrl.getState().activeAccountId!;
    ctrl.addAccount();
    await ctrl.connectWithInput("https://y.example");
    await ctrl.signInWithPassword("pw");
    await oldDelStarted.promise;
    await ctrl.switchAccount(idX);

    // Retry X (#3) times out.
    await ctrl.registerPushNotifications();
    await retryStarted.promise;
    // Old DELETE settles while #3 is pending -> marks #3 for reapply.
    releaseOldDel.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(remoteX).toBe(false);

    // #3 rejects -> MUST trigger repair (#4) to restore X remotely!
    releaseRetry.resolve();
    await new Promise((r) => setTimeout(r, 40));
    expect(xCalls).toBe(4);
    expect(remoteX).toBe(true);
    expect(ctrl.getState().pushRegistration?.token).toBe("tok-retry-heal");
    ctrl.stop();
  }

  // 8. Late DELETE against committed X with stalled corrective POST stops reporting push ready.
  {
    const oldDelStarted = deferred();
    const releaseOldDel = deferred();
    const repairStarted = deferred();
    const repairStalled = deferred();
    let xCalls = 0;
    const bridge = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "tok-stalled-repair",
      }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 20,
      registerPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          xCalls += 1;
          if (xCalls === 3) {
            repairStarted.resolve();
            await repairStalled.promise;
          }
        }
      },
      unregisterPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          oldDelStarted.resolve();
          await releaseOldDel.promise;
        }
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://x.example");
    await ctrl.signInWithPassword("pw");
    const idX = ctrl.getState().activeAccountId!;
    ctrl.addAccount();
    await ctrl.connectWithInput("https://y.example");
    await ctrl.signInWithPassword("pw");
    await oldDelStarted.promise;
    await ctrl.switchAccount(idX);
    expect(ctrl.getState().pushRegistration?.token).toBe("tok-stalled-repair");

    releaseOldDel.resolve();
    await repairStarted.promise;
    await new Promise((r) => setTimeout(r, 40));
    // Client must NOT keep claiming push is ready while repair timed out!
    expect(ctrl.getState().pushRegistration).toBeUndefined();
    expect(ctrl.getState().pushStatus).toContain("timed out");
    ctrl.stop();
  }

  // 9. Timed-out old DELETE that REJECTS must NOT trigger unnecessary repair or clear ownership before signOut.
  {
    const oldDelStarted = deferred();
    const rejectOldDel = deferred();
    let xRegCalls = 0;
    let remoteX = false;
    const bridge = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "tok-rejected-del",
      }),
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 20,
      registerPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          xRegCalls += 1;
          if (xRegCalls >= 3) {
            throw new Error("offline");
          }
          remoteX = true;
        }
      },
      unregisterPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          if (xRegCalls === 1) {
            oldDelStarted.resolve();
            await rejectOldDel.promise;
            throw new Error("delete failed offline");
          }
          remoteX = false;
        }
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://x.example");
    await ctrl.signInWithPassword("pw");
    const idX = ctrl.getState().activeAccountId!;
    ctrl.addAccount();
    await ctrl.connectWithInput("https://y.example");
    await ctrl.signInWithPassword("pw");
    await oldDelStarted.promise;
    await ctrl.switchAccount(idX);
    expect(xRegCalls).toBe(2);

    // Reject old DELETE -> host still has X, so NO repair POST should fire!
    rejectOldDel.resolve();
    await new Promise((r) => setTimeout(r, 35));
    expect(xRegCalls).toBe(2);
    expect(ctrl.getState().pushRegistration?.token).toBe("tok-rejected-del");

    // Sign out MUST still delete X remotely!
    await ctrl.signOut();
    expect(remoteX).toBe(false);
    ctrl.stop();
  }
});

test("R4 Pass 3 [P2]: duplicate live payload during restoration wait, Tauri store delete/save split failure, and stalled DELETE vs replacement controller", async () => {
  // 10. Duplicate live A arriving while drained route A awaits pendingRestoration must be dropped so buffered B survives.
  {
    const launchPaused = deferred();
    const releaseLaunch = deferred();
    const refreshPaused = deferred();
    const releaseRefresh = deferred();
    let emitLaunch: ((payload: string) => void) | undefined;
    const routeA =
      "takos://open?host_url=https%3A%2F%2Fsaved.example&path=%2Froom%2F1";
    const connectB =
      "takos://connect?host_url=https%3A%2F%2Fb.example&product=takos";
    const base = makeBridge();
    const { saveMobileAccountSessionWithEviction } = await import(
      "../../src/accounts.ts"
    );
    await saveMobileAccountSessionWithEviction({
      adapter,
      nativeBridge: base,
      session: {
        hostUrl: "https://saved.example",
        product: "takos",
        oidcIssuer: "https://saved.example",
        oidcClientId: "takos-mobile",
        accessToken: "acc-old",
        refreshToken: "ref-old",
        tokenType: "Bearer",
        createdAt: "2020-01-01T00:00:00.000Z",
        expiresAt: "2020-01-01T00:01:00.000Z",
      },
    });
    const fetchWithSlowRefresh: FetchLike = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer: url.origin,
          authorization_endpoint: `${url.origin}/authorize`,
          token_endpoint: `${url.origin}/token`,
        });
      }
      if (url.pathname === "/token") {
        refreshPaused.resolve();
        await releaseRefresh.promise;
        return Response.json({
          access_token: "acc-new",
          refresh_token: "ref-new",
          token_type: "Bearer",
          expires_in: 3600,
        });
      }
      return makeHostFetch()(input);
    };
    const openedRoutes: string[] = [];
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: {
        ...base,
        getLaunchPayload: async () => {
          launchPaused.resolve();
          await releaseLaunch.promise;
          return routeA;
        },
        onLaunchPayload: async (listener) => {
          emitLaunch = listener;
          return () => {
            emitLaunch = undefined;
          };
        },
      },
      fetch: fetchWithSlowRefresh,
      openHostRoute: async ({ path }) => {
        openedRoutes.push(path);
      },
    });
    const starting = ctrl.start();
    await launchPaused.promise;
    await refreshPaused.promise;
    // Manual host select invalidates initial routeA, then fresh routeA + connectB arrive while buffering.
    await ctrl.connectWithInput("https://manual.example");
    emitLaunch?.(routeA);
    emitLaunch?.(connectB);
    releaseLaunch.resolve();
    await new Promise((r) => setTimeout(r, 20));
    // Now drained routeA is awaiting pendingRestoration; deliver duplicate live routeA!
    emitLaunch?.(routeA);
    releaseRefresh.resolve();
    await starting;
    expect(openedRoutes).toEqual(["/room/1"]);
    expect(ctrl.getState().discovery?.hostUrl).toBe("https://b.example");
    ctrl.stop();
  }

  // 11. Tauri store where handle.delete() clears in-memory cache before handle.save() throws transiently
  //     must still write tombstone to disk so cold start rejects cancelled callback.
  {
    const disk = new Map<string, string>();
    const memory = new Map<string, string>();
    let failNextSave = false;
    const base = makeBridge();
    const tauriLikeStorage = {
      kind: "device-persistent" as const,
      async get(key: string) {
        return memory.get(key);
      },
      async set(key: string, value: string) {
        memory.set(key, value);
        if (failNextSave) {
          failNextSave = false;
          throw new Error("transient save error");
        }
        disk.set(key, value);
      },
      async delete(key: string) {
        memory.delete(key);
        if (failNextSave) {
          failNextSave = false;
          throw new Error("transient save error after in-memory delete");
        }
        disk.delete(key);
      },
    };
    const ctrl1 = createMobileClientController({
      adapter,
      nativeBridge: { ...base, storage: tauriLikeStorage },
      fetch: makeHostFetch(),
    });
    await ctrl1.start();
    await ctrl1.connectWithInput("https://a.example");
    await ctrl1.signInWithPassword("pw");
    ctrl1.addAccount();
    await ctrl1.openHostCenter();
    const cancelledNonce = new URL(base.systemOpened[0]!).searchParams.get(
      "handoff_nonce",
    )!;
    failNextSave = true;
    ctrl1.cancelAddAccount();
    await new Promise((r) => setTimeout(r, 25));
    ctrl1.stop();

    // Cold-start reads fresh from `disk` (simulating process restart after failed save()).
    const coldStorage = {
      kind: "device-persistent" as const,
      async get(key: string) {
        return disk.get(key);
      },
      async set(key: string, value: string) {
        disk.set(key, value);
      },
      async delete(key: string) {
        disk.delete(key);
      },
    };
    const ctrl2 = createMobileClientController({
      adapter,
      nativeBridge: {
        ...base,
        storage: coldStorage,
        getLaunchPayload: async () =>
          `takos://connect?host_url=${encodeURIComponent("https://b.example")}&product=takos&handoff_nonce=${cancelledNonce}`,
      },
      fetch: makeHostFetch(),
    });
    await ctrl2.start();
    expect(ctrl2.getState().addingAccount).toBe(false);
    expect(ctrl2.getState().roundtripVerified).toBe(false);
    ctrl2.stop();
  }

  // 12. Old controller's DELETE stalled BEFORE mutating shared storage must restore replacement's fresh nonce
  //     so even a cold third controller verifies the replacement callback.
  {
    const base = makeBridge();
    const deletePaused = deferred();
    const releaseDelete = deferred();
    let stalledFirstDelete = true;
    const sharedStorage = {
      kind: "device-persistent" as const,
      get: (key: string) => base.storage!.get(key),
      set: (key: string, value: string) => base.storage!.set(key, value),
      delete: async (key: string) => {
        if (key.includes("handoff_nonce") && stalledFirstDelete) {
          stalledFirstDelete = false;
          deletePaused.resolve();
          await releaseDelete.promise;
        }
        await base.storage!.delete(key);
      },
    };
    const oldCtrl = createMobileClientController({
      adapter,
      nativeBridge: {
        ...base,
        storage: sharedStorage,
        openSystemUrl: async () => {
          throw new Error("launch failed");
        },
      },
      fetch: makeHostFetch(),
    });
    const failedOpen = oldCtrl.openHostCenter().catch(() => undefined);
    await deletePaused.promise;
    oldCtrl.stop();

    const replacementCtrl = createMobileClientController({
      adapter,
      nativeBridge: { ...base, storage: sharedStorage },
      fetch: makeHostFetch(),
    });
    await replacementCtrl.openHostCenter();
    const freshNonce = new URL(base.systemOpened.at(-1)!).searchParams.get(
      "handoff_nonce",
    )!;
    replacementCtrl.stop();

    // Release old controller's stalled DELETE (which runs AFTER replacement saved freshNonce).
    releaseDelete.resolve();
    await failedOpen;
    await new Promise((r) => setTimeout(r, 25));

    // Cold third controller reading shared storage MUST verify freshNonce!
    const coldCtrl = createMobileClientController({
      adapter,
      nativeBridge: {
        ...base,
        storage: sharedStorage,
        getLaunchPayload: async () =>
          `takos://connect?host_url=${encodeURIComponent("https://third.example")}&product=takos&handoff_nonce=${freshNonce}`,
      },
      fetch: makeHostFetch(),
    });
    await coldCtrl.start();
    expect(coldCtrl.getState().discovery?.hostUrl).toBe("https://third.example");
    expect(coldCtrl.getState().roundtripVerified).toBe(true);
    coldCtrl.stop();
  }
});

test("R4 Pass 4 edge hardening: token rotation clears deleted previous registration before timed-out repair, and stalled delete/get/set races preserve replacement handoff", async () => {
  // 1. Token rotation X->Y->X where late DELETE X triggers repair X after Y is deleted
  //    must clear deleted local Y so a subsequent Y token-refresh re-registers Y on the host.
  {
    const remote = new Set<string>();
    const oldDel = deferred();
    const postX2 = deferred();
    const repairX3 = deferred();
    let token = "X";
    let xCalls = 0;
    let emitRefresh: ((reg: MobilePushRegistration) => void) | undefined;
    const bridge = makeBridge({
      registerPushNotifications: async () => ({ provider: "apns", token }),
      onPushTokenRefresh: async (_opts, listener) => {
        emitRefresh = listener;
        return () => {
          emitRefresh = undefined;
        };
      },
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 15,
      registerPush: async ({ registration: { token: t } }) => {
        if (t === "X") {
          xCalls += 1;
          if (xCalls === 3) await repairX3.promise;
        }
        remote.add(t);
        if (t === "X" && xCalls === 2) await postX2.promise;
      },
      unregisterPush: async ({ registration: { token: t } }) => {
        if (t === "X") await oldDel.promise;
        remote.delete(t);
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://x.example");
    await ctrl.signInWithPassword("pw");
    expect(ctrl.getState().pushRegistration?.token).toBe("X");

    token = "Y";
    await ctrl.registerPushNotifications();
    expect(ctrl.getState().pushRegistration?.token).toBe("Y");

    token = "X";
    await ctrl.registerPushNotifications();
    oldDel.resolve();
    await new Promise((r) => setTimeout(r, 20));
    postX2.resolve();
    await new Promise((r) => setTimeout(r, 40));

    // Y was deleted on host and X repair timed out -> local pushRegistration must NOT still be Y!
    expect(remote.size).toBe(0);
    expect(ctrl.getState().pushRegistration).toBeUndefined();

    // Refresh event for Y must now actually POST Y back to host!
    emitRefresh?.({ provider: "apns", token: "Y" });
    await new Promise((r) => setTimeout(r, 30));
    expect(remote.has("Y")).toBe(true);
    expect(ctrl.getState().pushRegistration?.token).toBe("Y");
    ctrl.stop();
  }

  // 2. Stalled DELETE throwing after mutation, stalled GET, and concurrent setPaused all preserve replacement handoff.
  for (const mode of ["delete-throws", "get-stalled", "set-paused"] as const) {
    const base = makeBridge();
    const pauseGate = deferred();
    const releaseGate = deferred();
    const failOpen = deferred();
    let armed = true;
    let sets = 0;
    const setPaused = deferred();
    const releaseSet = deferred();
    const sharedStorage = {
      kind: "device-persistent" as const,
      async get(key: string) {
        const value = await base.storage!.get(key);
        if (mode === "get-stalled" && key.includes("handoff_nonce") && armed) {
          armed = false;
          pauseGate.resolve();
          await releaseGate.promise;
        }
        return value;
      },
      async set(key: string, value: string) {
        if (mode === "set-paused" && key.includes("handoff_nonce")) {
          sets += 1;
          if (sets === 2) {
            setPaused.resolve();
            await releaseSet.promise;
          }
        }
        await base.storage!.set(key, value);
      },
      async delete(key: string) {
        let shouldThrow = false;
        if (
          (mode === "delete-throws" || mode === "set-paused") &&
          key.includes("handoff_nonce") &&
          armed
        ) {
          armed = false;
          shouldThrow = mode === "delete-throws";
          pauseGate.resolve();
          await releaseGate.promise;
        }
        await base.storage!.delete(key);
        if (shouldThrow) {
          throw new Error("save failed after deletion");
        }
      },
    };
    const oldCtrl = createMobileClientController({
      adapter,
      nativeBridge: {
        ...base,
        storage: sharedStorage,
        openSystemUrl: async () => {
          if (mode === "set-paused") await failOpen.promise;
          throw new Error("launch failed");
        },
      },
      fetch: makeHostFetch(),
    });
    const failedOpen = oldCtrl.openHostCenter().catch(() => undefined);

    let freshNonce: string;
    if (mode === "set-paused") {
      await new Promise((r) => setTimeout(r, 10));
      const replacementCtrl = createMobileClientController({
        adapter,
        nativeBridge: { ...base, storage: sharedStorage },
        fetch: makeHostFetch(),
      });
      const next = replacementCtrl.openHostCenter();
      await setPaused.promise;
      failOpen.resolve();
      await pauseGate.promise;
      oldCtrl.stop();
      releaseSet.resolve();
      await next;
      freshNonce = new URL(base.systemOpened.at(-1)!).searchParams.get(
        "handoff_nonce",
      )!;
      replacementCtrl.stop();
    } else {
      await pauseGate.promise;
      oldCtrl.stop();
      const replacementCtrl = createMobileClientController({
        adapter,
        nativeBridge: { ...base, storage: sharedStorage },
        fetch: makeHostFetch(),
      });
      await replacementCtrl.openHostCenter();
      freshNonce = new URL(base.systemOpened.at(-1)!).searchParams.get(
        "handoff_nonce",
      )!;
      replacementCtrl.stop();
    }

    releaseGate.resolve();
    await failedOpen;
    await new Promise((r) => setTimeout(r, 25));

    const coldCtrl = createMobileClientController({
      adapter,
      nativeBridge: {
        ...base,
        storage: sharedStorage,
        getLaunchPayload: async () =>
          `takos://connect?host_url=${encodeURIComponent("https://verified.example")}&product=takos&handoff_nonce=${freshNonce}`,
      },
      fetch: makeHostFetch(),
    });
    await coldCtrl.start();
    expect(coldCtrl.getState().discovery?.hostUrl).toBe(
      "https://verified.example",
    );
    expect(coldCtrl.getState().roundtripVerified).toBe(true);
    coldCtrl.stop();
  }
});

test("R4 final hardening: unlock during locked switch, consumed nonce not resurrected by stale delete, cross-controller push ownership, same-token refresh after late delete, and delayed set/tombstone restoration", async () => {
  // 1. Unlocking B succeeding while locked switch to A is persisting keeps session AND activeAccountId on B.
  {
    const writePaused = deferred();
    const releaseWrite = deferred();
    let holdWrite = false;
    const bridge = makeBridge({
      biometricAuth: true,
      checkBiometricAvailable: async () => true,
      authenticateBiometric: async () => true,
      onStorageSet: async (key) => {
        if (holdWrite && key.endsWith(".accounts")) {
          holdWrite = false;
          writePaused.resolve();
          await releaseWrite.promise;
        }
      },
    });
    const seeder = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
    });
    await seeder.start();
    await seeder.connectWithInput("https://a.example");
    await seeder.signInWithPassword("pw");
    const idA = seeder.getState().activeAccountId!;
    seeder.addAccount();
    await seeder.connectWithInput("https://b.example");
    await seeder.signInWithPassword("pw");
    const idB = seeder.getState().activeAccountId!;
    seeder.stop();

    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      sessionUnlock: { restoreMode: "required" },
    });
    await ctrl.start();
    expect(ctrl.getState().lockedSession?.hostUrl).toBe("https://b.example");
    holdWrite = true;
    const swA = ctrl.switchAccount(idA);
    await writePaused.promise;
    const unlockB = ctrl.unlockSession();
    releaseWrite.resolve();
    await Promise.all([swA, unlockB]);

    expect(ctrl.getState().session?.hostUrl).toBe("https://b.example");
    expect(ctrl.getState().activeAccountId).toBe(idB);
    const persisted = JSON.parse(
      bridge.storageMap.get("takosumi.mobile.takos.accounts")!,
    ) as { activeId: string };
    expect(persisted.activeId).toBe(idB);
    ctrl.stop();
  }

  // 2. Replacement controller consuming its nonce after an older DELETE removed it from storage
  //    (before the older DELETE resolves) must NOT let the older DELETE resurrect the consumed nonce.
  {
    const base = makeBridge();
    const deleteRemovedEntry = deferred();
    const releaseOldDelete = deferred();
    let stalledFirstDelete = true;
    const sharedStorage = {
      kind: "device-persistent" as const,
      get: (key: string) => base.storage!.get(key),
      set: (key: string, value: string) => base.storage!.set(key, value),
      delete: async (key: string) => {
        if (key.includes("handoff_nonce") && stalledFirstDelete) {
          stalledFirstDelete = false;
          // Pause before deletion so newCtrl saves N2, then delete N2 and pause BEFORE resolving.
          await deleteRemovedEntry.promise;
          await base.storage!.delete(key);
          await releaseOldDelete.promise;
          return;
        }
        await base.storage!.delete(key);
      },
    };
    const oldCtrl = createMobileClientController({
      adapter,
      nativeBridge: {
        ...base,
        storage: sharedStorage,
        openSystemUrl: async () => {
          throw new Error("launch failed");
        },
      },
      fetch: makeHostFetch(),
    });
    const failedOpen = oldCtrl.openHostCenter().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 10));
    oldCtrl.stop();

    const newCtrl = createMobileClientController({
      adapter,
      nativeBridge: { ...base, storage: sharedStorage },
      fetch: makeHostFetch(),
    });
    await newCtrl.openHostCenter();
    const freshNonce = new URL(base.systemOpened.at(-1)!).searchParams.get(
      "handoff_nonce",
    )!;
    // Let oldCtrl's DELETE wipe N2 from disk, while STILL stalled before resolving.
    deleteRemovedEntry.resolve();
    await new Promise((r) => setTimeout(r, 10));
    // Now newCtrl consumes freshNonce in-memory (disk is currently empty)!
    await newCtrl.handleLaunchPayload(
      `takos://connect?host_url=${encodeURIComponent("https://used.example")}&product=takos&handoff_nonce=${freshNonce}`,
    );
    expect(newCtrl.getState().roundtripVerified).toBe(true);
    newCtrl.stop();

    // Now release oldCtrl's DELETE -> MUST NOT resurrect the already-consumed freshNonce!
    releaseOldDelete.resolve();
    await failedOpen;
    await new Promise((r) => setTimeout(r, 20));

    const replayCtrl = createMobileClientController({
      adapter,
      nativeBridge: {
        ...base,
        storage: sharedStorage,
        getLaunchPayload: async () =>
          `takos://connect?host_url=${encodeURIComponent("https://replay.example")}&product=takos&handoff_nonce=${freshNonce}`,
      },
      fetch: makeHostFetch(),
    });
    await replayCtrl.start();
    expect(replayCtrl.getState().roundtripVerified).toBe(false);
    replayCtrl.stop();
  }

  // 3. Timed-out repair completing after stop() must NOT unregister identical pusher owned by replacement controller.
  {
    const oldDel = deferred();
    const repairStalled = deferred();
    const repairStarted = deferred();
    let xCalls = 0;
    let remoteX = false;
    const base = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "shared-cross-ctrl-tok",
      }),
    });
    const ctrl1 = createMobileClientController({
      adapter,
      nativeBridge: base,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 15,
      registerPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          xCalls += 1;
          if (xCalls === 3) {
            repairStarted.resolve();
            await repairStalled.promise;
          }
          remoteX = true;
        }
      },
      unregisterPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          if (xCalls === 1) await oldDel.promise;
          remoteX = false;
        }
      },
    });
    await ctrl1.start();
    await ctrl1.connectWithInput("https://x.example");
    await ctrl1.signInWithPassword("pw");
    const idX = ctrl1.getState().activeAccountId!;
    ctrl1.addAccount();
    await ctrl1.connectWithInput("https://y.example");
    await ctrl1.signInWithPassword("pw");
    await ctrl1.switchAccount(idX);

    // Trigger repair #3 on ctrl1, let it time out, then stop ctrl1.
    oldDel.resolve();
    await repairStarted.promise;
    await new Promise((r) => setTimeout(r, 30));
    ctrl1.stop();

    // Start replacement ctrl2 sharing storage and commit X cleanly!
    const ctrl2 = createMobileClientController({
      adapter,
      nativeBridge: base,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 15,
      registerPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") remoteX = true;
      },
      unregisterPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") remoteX = false;
      },
    });
    await ctrl2.start();
    expect(remoteX).toBe(true);
    expect(ctrl2.getState().pushRegistration?.token).toBe(
      "shared-cross-ctrl-tok",
    );

    // Release ctrl1's stale repair -> MUST NOT delete ctrl2's committed X!
    repairStalled.resolve();
    await new Promise((r) => setTimeout(r, 30));
    expect(remoteX).toBe(true);
    ctrl2.stop();
  }

  // 4. Same-token refresh event while a timed-out retry is marked for reapply must POST to host.
  {
    const oldDel = deferred();
    const retryStalled = deferred();
    let xCalls = 0;
    let remoteX = false;
    let emitRefresh: ((reg: MobilePushRegistration) => void) | undefined;
    const bridge = makeBridge({
      registerPushNotifications: async () => ({
        provider: "apns",
        token: "same-tok-reapply",
      }),
      onPushTokenRefresh: async (_opts, listener) => {
        emitRefresh = listener;
        return () => {
          emitRefresh = undefined;
        };
      },
    });
    const ctrl = createMobileClientController({
      adapter,
      nativeBridge: bridge,
      fetch: makeHostFetch(),
      cleanupTimeoutMs: 15,
      registerPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          xCalls += 1;
          if (xCalls === 3) await retryStalled.promise;
          remoteX = true;
        }
      },
      unregisterPush: async ({ session }) => {
        if (session.hostUrl === "https://x.example") {
          await oldDel.promise;
          remoteX = false;
        }
      },
    });
    await ctrl.start();
    await ctrl.connectWithInput("https://x.example");
    await ctrl.signInWithPassword("pw");
    const idX = ctrl.getState().activeAccountId!;
    ctrl.addAccount();
    await ctrl.connectWithInput("https://y.example");
    await ctrl.signInWithPassword("pw");
    await ctrl.switchAccount(idX);

    // Start retry #3 (times out), then let old DELETE settle -> marks #3 pendingNeedsReapply.
    await ctrl.registerPushNotifications();
    oldDel.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(remoteX).toBe(false);

    // Emit same-token refresh -> MUST actually POST (#4) instead of skipping!
    emitRefresh?.({ provider: "apns", token: "same-tok-reapply" });
    await new Promise((r) => setTimeout(r, 30));
    expect(xCalls).toBe(4);
    expect(remoteX).toBe(true);
    retryStalled.resolve();
    ctrl.stop();
  }

  // 5. Stopped controller's delayed storage.set AND delayed fallback tombstone both restore replacement's newer nonce.
  for (const mode of ["delayed-set", "delayed-tombstone"] as const) {
    const base = makeBridge();
    const pauseOp = deferred();
    const releaseOp = deferred();
    let armed = true;
    const sharedStorage = {
      kind: "device-persistent" as const,
      get: (key: string) => base.storage!.get(key),
      async set(key: string, value: string) {
        if (mode === "delayed-set" && key.includes("handoff_nonce") && armed) {
          armed = false;
          pauseOp.resolve();
          await releaseOp.promise;
        }
        if (
          mode === "delayed-tombstone" &&
          key.includes("handoff_nonce") &&
          value.includes('"cancelled":true') &&
          armed
        ) {
          armed = false;
          pauseOp.resolve();
          await releaseOp.promise;
        }
        await base.storage!.set(key, value);
      },
      async delete(key: string) {
        if (mode === "delayed-tombstone" && key.includes("handoff_nonce")) {
          throw new Error("delete failed");
        }
        await base.storage!.delete(key);
      },
    };
    const oldCtrl = createMobileClientController({
      adapter,
      nativeBridge: { ...base, storage: sharedStorage },
      fetch: makeHostFetch(),
    });
    let oldPending: Promise<void>;
    if (mode === "delayed-set") {
      oldPending = oldCtrl.openHostCenter();
      await pauseOp.promise;
      oldCtrl.stop();
    } else {
      await oldCtrl.openHostCenter();
      oldCtrl.cancelAddAccount();
      await pauseOp.promise;
      oldCtrl.stop();
      oldPending = Promise.resolve();
    }

    const newCtrl = createMobileClientController({
      adapter,
      nativeBridge: { ...base, storage: sharedStorage },
      fetch: makeHostFetch(),
    });
    await newCtrl.openHostCenter();
    const freshNonce = new URL(base.systemOpened.at(-1)!).searchParams.get(
      "handoff_nonce",
    )!;
    newCtrl.stop();

    releaseOp.resolve();
    await oldPending;
    await new Promise((r) => setTimeout(r, 25));

    const coldCtrl = createMobileClientController({
      adapter,
      nativeBridge: {
        ...base,
        storage: base.storage,
        getLaunchPayload: async () =>
          `takos://connect?host_url=${encodeURIComponent("https://restored.example")}&product=takos&handoff_nonce=${freshNonce}`,
      },
      fetch: makeHostFetch(),
    });
    await coldCtrl.start();
    expect(coldCtrl.getState().discovery?.hostUrl).toBe(
      "https://restored.example",
    );
    expect(coldCtrl.getState().roundtripVerified).toBe(true);
    coldCtrl.stop();
  }
});
