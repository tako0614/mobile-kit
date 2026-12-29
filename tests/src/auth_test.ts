import { expect, test } from "bun:test";
import {
  beginMobileOidcSignIn,
  clearMobileSession,
  completeMobileOidcSignIn,
  createBrowserNativeBridge,
  ensureFreshMobileSession,
  isOidcCallbackPayload,
  isOidcCallbackPayloadForAdapter,
  loadMobileAccounts,
  loadMobileSession,
  mobileAccountSessionStorageKey,
  mobileAuthRequestStorageKey,
  mobileSessionStorageKey,
  persistMobileSession,
  refreshMobileSession,
  revokeMobileOidcSession,
  signInWithMobilePassword,
  type FetchLike,
  type BrowserNativeWindow,
  type MobileProductAdapter,
  type NativeBridge,
} from "../../src/index.ts";

const adapter: MobileProductAdapter = {
  product: "takos",
  appName: "Takos",
  hostNoun: "Takos host",
  hostCenterLabel: "Host Takos",
  hostCenterUrl: "https://operator.example/install",
  hostCenterSource: {
    git: "https://github.com/acme/takos.git",
    path: "deploy/opentofu",
  },
  urlPlaceholder: "https://workspace.example.com",
  primaryActionLabel: "Connect",
  accentColor: "#166534",
  mobileScheme: "takos",
};

test("beginMobileOidcSignIn stores request and returns authorize URL", async () => {
  const bridge = memoryBridge();
  const result = await beginMobileOidcSignIn({
    adapter,
    discovery: {
      hostUrl: "https://host.example",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile-host-example",
      oidcDiscoveryUrl: "https://host.example/.well-known/openid-configuration",
      product: {
        product: "takos",
        endpoints: {
          notificationPushers: "https://host.example/api/notifications/pushers",
        },
      },
    },
    nativeBridge: bridge,
    fetch: oidcFetch(),
  });

  const url = new URL(result.authorizationUrl);
  expect(url.origin + url.pathname).toBe(
    "https://host.example/oauth/authorize",
  );
  expect(url.searchParams.get("client_id")).toBe("takos-mobile-host-example");
  expect(url.searchParams.get("redirect_uri")).toBe("takos://oauth/callback");
  expect(
    await bridge.secureStore?.get(mobileAuthRequestStorageKey(adapter)),
  ).toContain('"hostUrl":"https://host.example"');
  expect(result.request.oidcClientId).toBe("takos-mobile-host-example");
  expect(
    await bridge.secureStore?.get(mobileAuthRequestStorageKey(adapter)),
  ).toContain('"notificationPushers"');
});

test("beginMobileOidcSignIn requires a discovery-advertised client id", async () => {
  await expect(
    beginMobileOidcSignIn({
      adapter,
      discovery: {
        hostUrl: "https://host.example",
        oidcIssuer: "https://accounts.example",
        oidcDiscoveryUrl:
          "https://accounts.example/.well-known/openid-configuration",
      },
      nativeBridge: memoryBridge(),
      fetch: oidcFetch(),
    }),
  ).rejects.toThrow("Host does not advertise a mobile OIDC client id.");
});

test("completeMobileOidcSignIn exchanges code and stores session", async () => {
  const bridge = memoryBridge();
  await beginMobileOidcSignIn({
    adapter,
    discovery: {
      hostUrl: "https://host.example",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile-host-example",
      oidcDiscoveryUrl: "https://host.example/.well-known/openid-configuration",
      product: {
        product: "takos",
        endpoints: {
          notificationPushers: "/api/notifications/pushers",
        },
      },
    },
    nativeBridge: bridge,
    fetch: oidcFetch(),
  });
  const pending = JSON.parse(
    (await bridge.secureStore?.get(mobileAuthRequestStorageKey(adapter))) ?? "",
  ) as { state: string };

  const session = await completeMobileOidcSignIn({
    adapter,
    nativeBridge: bridge,
    callbackUrl: `takos://oauth/callback?code=code-1&state=${pending.state}`,
    fetch: oidcFetch(),
    now: () => new Date("2026-06-30T00:00:00.000Z"),
  });

  expect(session.accessToken).toBe("access-1");
  expect(session.oidcClientId).toBe("takos-mobile-host-example");
  expect(session.productEndpoints?.notificationPushers).toBe(
    "/api/notifications/pushers",
  );
  expect(session.expiresAt).toBe("2026-06-30T01:00:00.000Z");
  expect(
    (await loadMobileSession({ adapter, nativeBridge: bridge }))?.hostUrl,
  ).toBe("https://host.example");
});

test("completeMobileOidcSignIn accepts only the registered callback target", async () => {
  const bridge = memoryBridge();
  await beginMobileOidcSignIn({
    adapter,
    discovery: {
      hostUrl: "https://host.example",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile-host-example",
    },
    nativeBridge: bridge,
    fetch: oidcFetch(),
  });
  const pending = JSON.parse(
    (await bridge.secureStore?.get(mobileAuthRequestStorageKey(adapter))) ?? "",
  ) as { state: string };

  await expect(
    completeMobileOidcSignIn({
      adapter,
      nativeBridge: bridge,
      callbackUrl: `takos://connect?code=code-1&state=${pending.state}`,
      fetch: oidcFetch(),
    }),
  ).rejects.toThrow(
    "OIDC callback URL does not match the registered redirect URI.",
  );
});

test("completeMobileOidcSignIn exchanges the IdP token for a host session when advertised", async () => {
  const bridge = memoryBridge();
  const fetcher: FetchLike = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/auth/mobile/oidc")) {
      expect(await new Response(init?.body).json()).toEqual({
        id_token: "id-1",
      });
      return Response.json({
        access_token: "host-session",
        token_type: "Bearer",
        expires_in: 7200,
      });
    }
    return oidcFetchWithIdToken()(input, init);
  };
  await beginMobileOidcSignIn({
    adapter,
    discovery: {
      hostUrl: "https://host.example",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile-host-example",
      oidcDiscoveryUrl: "https://host.example/.well-known/openid-configuration",
      product: {
        product: "takos",
        endpoints: { mobileOidcExchange: "/api/auth/mobile/oidc" },
      },
    },
    nativeBridge: bridge,
    fetch: fetcher,
  });
  const pending = JSON.parse(
    (await bridge.secureStore?.get(mobileAuthRequestStorageKey(adapter))) ?? "",
  ) as { state: string };
  const session = await completeMobileOidcSignIn({
    adapter,
    nativeBridge: bridge,
    callbackUrl: `takos://oauth/callback?code=code-1&state=${pending.state}`,
    fetch: fetcher,
    now: () => new Date("2026-07-16T00:00:00.000Z"),
  });
  expect(session.accessToken).toBe("host-session");
  expect(session.refreshToken).toBeUndefined();
  expect(session.expiresAt).toBe("2026-07-16T02:00:00.000Z");
});

test("signInWithMobilePassword stores the host session", async () => {
  const bridge = memoryBridge();
  const session = await signInWithMobilePassword({
    adapter,
    discovery: {
      hostUrl: "https://host.example",
      authMethods: { oidc: false, password: true },
      product: {
        product: "takos",
        endpoints: { mobilePasswordLogin: "/api/auth/mobile/login" },
      },
    },
    nativeBridge: bridge,
    password: "secret",
    fetch: async (_input, init) => {
      expect(init?.redirect).toBe("error");
      expect(init?.maxRedirections).toBe(0);
      expect(await new Response(init?.body).json()).toEqual({
        password: "secret",
      });
      return Response.json({
        access_token: "password-session",
        token_type: "Bearer",
        expires_in: 3600,
      });
    },
    now: () => new Date("2026-07-16T00:00:00.000Z"),
  });
  expect(session.accessToken).toBe("password-session");
  expect(
    (await loadMobileSession({ adapter, nativeBridge: bridge }))?.accessToken,
  ).toBe("password-session");
});

test("signInWithMobilePassword preserves password whitespace", async () => {
  const bridge = memoryBridge();
  await signInWithMobilePassword({
    adapter,
    discovery: {
      hostUrl: "https://host.example",
      authMethods: { oidc: false, password: true },
      product: {
        product: "takos",
        endpoints: { mobilePasswordLogin: "/api/auth/mobile/login" },
      },
    },
    nativeBridge: bridge,
    password: " secret ",
    fetch: async (_input, init) => {
      expect(await new Response(init?.body).json()).toEqual({
        password: " secret ",
      });
      return Response.json({
        access_token: "password-session",
        token_type: "Bearer",
      });
    },
  });
});

test("completeMobileOidcSignIn can return a session without persisting it", async () => {
  const bridge = memoryBridge();
  await beginMobileOidcSignIn({
    adapter,
    discovery: {
      hostUrl: "https://host.example",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile-host-example",
      oidcDiscoveryUrl: "https://host.example/.well-known/openid-configuration",
    },
    nativeBridge: bridge,
    fetch: oidcFetch(),
  });
  const pending = JSON.parse(
    (await bridge.secureStore?.get(mobileAuthRequestStorageKey(adapter))) ?? "",
  ) as { state: string };

  const session = await completeMobileOidcSignIn({
    adapter,
    nativeBridge: bridge,
    callbackUrl: `takos://oauth/callback?code=code-1&state=${pending.state}`,
    persistSession: false,
    fetch: oidcFetch(),
  });

  expect(session.accessToken).toBe("access-1");
  expect(
    await loadMobileSession({ adapter, nativeBridge: bridge }),
  ).toBeUndefined();
  expect(
    await bridge.secureStore?.get(mobileAuthRequestStorageKey(adapter)),
  ).toBeUndefined();
});

test("persistMobileSession explicitly saves an exchanged session", async () => {
  const bridge = dualStoreBridge();
  await bridge.storage?.set(mobileSessionStorageKey(adapter), "legacy-session");
  await beginMobileOidcSignIn({
    adapter,
    discovery: {
      hostUrl: "https://host.example",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile-host-example",
      oidcDiscoveryUrl: "https://host.example/.well-known/openid-configuration",
    },
    nativeBridge: bridge,
    fetch: oidcFetch(),
  });
  const pending = JSON.parse(
    (await bridge.secureStore?.get(mobileAuthRequestStorageKey(adapter))) ?? "",
  ) as { state: string };
  const session = await completeMobileOidcSignIn({
    adapter,
    nativeBridge: bridge,
    callbackUrl: `takos://oauth/callback?code=code-1&state=${pending.state}`,
    persistSession: false,
    fetch: oidcFetch(),
  });

  await persistMobileSession({ adapter, nativeBridge: bridge, session });

  expect(
    (await loadMobileSession({ adapter, nativeBridge: bridge }))?.accessToken,
  ).toBe("access-1");
  const { activeId } = await loadMobileAccounts({ adapter, nativeBridge: bridge });
  expect(
    await bridge.secureStore?.get(
      mobileAccountSessionStorageKey(adapter, activeId ?? ""),
    ),
  ).toContain('"accessToken":"access-1"');
  expect(
    await bridge.secureStore?.get(mobileSessionStorageKey(adapter)),
  ).toBeUndefined();
  expect(
    await bridge.storage?.get(mobileSessionStorageKey(adapter)),
  ).toBeUndefined();
});

test("completeMobileOidcSignIn rejects and clears an expired pending request", async () => {
  const bridge = memoryBridge();
  await beginMobileOidcSignIn({
    adapter,
    discovery: {
      hostUrl: "https://host.example",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile-host-example",
      oidcDiscoveryUrl: "https://host.example/.well-known/openid-configuration",
    },
    nativeBridge: bridge,
    fetch: oidcFetch(),
    now: () => new Date("2026-06-30T00:00:00.000Z"),
  });
  const pending = JSON.parse(
    (await bridge.secureStore?.get(mobileAuthRequestStorageKey(adapter))) ?? "",
  ) as { state: string };

  await expect(
    completeMobileOidcSignIn({
      adapter,
      nativeBridge: bridge,
      callbackUrl: `takos://oauth/callback?code=code-1&state=${pending.state}`,
      fetch: oidcFetch(),
      now: () => new Date("2026-06-30T00:10:01.000Z"),
    }),
  ).rejects.toThrow("Pending mobile sign-in request has expired.");
  expect(
    await bridge.secureStore?.get(mobileAuthRequestStorageKey(adapter)),
  ).toBeUndefined();
});

test("mobile auth prefers secureStore and clears legacy persistent storage", async () => {
  const bridge = dualStoreBridge();
  await bridge.storage?.set(mobileSessionStorageKey(adapter), "legacy-session");

  await beginMobileOidcSignIn({
    adapter,
    discovery: {
      hostUrl: "https://host.example",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile-host-example",
      oidcDiscoveryUrl: "https://host.example/.well-known/openid-configuration",
    },
    nativeBridge: bridge,
    fetch: oidcFetch(),
  });
  const pending = JSON.parse(
    (await bridge.secureStore?.get(mobileAuthRequestStorageKey(adapter))) ?? "",
  ) as { state: string };
  await completeMobileOidcSignIn({
    adapter,
    nativeBridge: bridge,
    callbackUrl: `takos://oauth/callback?code=code-1&state=${pending.state}`,
    fetch: oidcFetch(),
    now: () => new Date("2026-06-30T00:00:00.000Z"),
  });

  const { activeId } = await loadMobileAccounts({ adapter, nativeBridge: bridge });
  const slot = mobileAccountSessionStorageKey(adapter, activeId ?? "");
  expect(await bridge.secureStore?.get(slot)).toContain(
    '"accessToken":"access-1"',
  );
  expect(await bridge.storage?.get(slot)).toBeUndefined();
  expect(
    await bridge.storage?.get(mobileSessionStorageKey(adapter)),
  ).toBeUndefined();
  expect(
    (await loadMobileSession({ adapter, nativeBridge: bridge }))?.accessToken,
  ).toBe("access-1");
  await clearMobileSession({ adapter, nativeBridge: bridge });
  expect(await bridge.secureStore?.get(slot)).toBeUndefined();
  expect(await bridge.storage?.get(slot)).toBeUndefined();
  expect(
    (await loadMobileAccounts({ adapter, nativeBridge: bridge })).accounts,
  ).toEqual([]);
});

test("browser OIDC credentials stay in bridge-scoped memory", async () => {
  const window = browserWindow();
  const bridge = createBrowserNativeBridge({ window });
  const pending = await beginMobileOidcSignIn({
    adapter,
    discovery: {
      hostUrl: "https://host.example",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile-host-example",
    },
    nativeBridge: bridge,
    fetch: oidcFetch(),
  });

  expect(
    await bridge.storage?.get(mobileAuthRequestStorageKey(adapter)),
  ).toBeUndefined();
  await completeMobileOidcSignIn({
    adapter,
    nativeBridge: bridge,
    callbackUrl:
      `takos://oauth/callback?code=code-1&state=${pending.request.state}`,
    fetch: oidcFetch(),
  });
  expect(
    await bridge.storage?.get(mobileSessionStorageKey(adapter)),
  ).toBeUndefined();
  expect(
    (await loadMobileSession({ adapter, nativeBridge: bridge }))?.accessToken,
  ).toBe("access-1");

  const reloadedBridge = createBrowserNativeBridge({ window });
  expect(
    await loadMobileSession({ adapter, nativeBridge: reloadedBridge }),
  ).toBeUndefined();
});

test("browser consumes a legacy plaintext session once without new fallback writes", async () => {
  const window = browserWindow();
  const bridge = createBrowserNativeBridge({ window });
  await bridge.storage?.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify({
      hostUrl: "https://host.example",
      product: "takos",
      accessToken: "legacy-access",
      tokenType: "Bearer",
      createdAt: "2026-06-30T00:00:00.000Z",
    }),
  );

  expect(
    (await loadMobileSession({ adapter, nativeBridge: bridge }))?.accessToken,
  ).toBe("legacy-access");
  expect(
    await bridge.storage?.get(mobileSessionStorageKey(adapter)),
  ).toBeUndefined();
  await persistMobileSession({
    adapter,
    nativeBridge: bridge,
    session: {
      hostUrl: "https://host.example",
      product: "takos",
      accessToken: "replacement-access",
      tokenType: "Bearer",
      createdAt: "2026-06-30T01:00:00.000Z",
    },
  });
  expect(
    await bridge.storage?.get(mobileSessionStorageKey(adapter)),
  ).toBeUndefined();
  expect(
    (
      await loadMobileSession({
        adapter,
        nativeBridge: createBrowserNativeBridge({ window }),
      })
    )?.accessToken,
  ).toBeUndefined();
});

test("refreshMobileSession rotates an expired mobile session", async () => {
  const bridge = memoryBridge();
  const expired = {
    hostUrl: "https://host.example",
    product: "takos" as const,
    oidcIssuer: "https://host.example",
    oidcClientId: "takos-mobile-host-example",
    accessToken: "expired-access",
    tokenType: "Bearer",
    refreshToken: "refresh-1",
    productEndpoints: {
      notificationPushers: "/api/notifications/pushers",
    },
    createdAt: "2026-06-30T00:00:00.000Z",
    expiresAt: "2026-06-30T00:30:00.000Z",
  };
  await persistMobileSession({ adapter, nativeBridge: bridge, session: expired });
  const session = await refreshMobileSession({
    adapter,
    nativeBridge: bridge,
    session: expired,
    fetch: oidcFetch(),
    now: () => new Date("2026-06-30T01:00:00.000Z"),
  });

  expect(session.accessToken).toBe("access-refreshed");
  expect(session.refreshToken).toBe("refresh-2");
  expect(session.productEndpoints?.notificationPushers).toBe(
    "/api/notifications/pushers",
  );
  expect(session.expiresAt).toBe("2026-06-30T02:00:00.000Z");
  expect(
    (await loadMobileSession({ adapter, nativeBridge: bridge }))?.accessToken,
  ).toBe("access-refreshed");
});

test("refreshMobileSession can return a rotation without persisting it", async () => {
  const bridge = memoryBridge();
  const session = await refreshMobileSession({
    adapter,
    nativeBridge: bridge,
    session: {
      hostUrl: "https://host.example",
      product: "takos",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile-host-example",
      accessToken: "expired-access",
      tokenType: "Bearer",
      refreshToken: "refresh-1",
      createdAt: "2026-06-30T00:00:00.000Z",
      expiresAt: "2026-06-30T00:30:00.000Z",
    },
    persistSession: false,
    fetch: oidcFetch(),
    now: () => new Date("2026-06-30T01:00:00.000Z"),
  });

  expect(session.accessToken).toBe("access-refreshed");
  expect(
    await bridge.secureStore?.get(mobileSessionStorageKey(adapter)),
  ).toBeUndefined();
});

test("refreshMobileSession rejects malformed token responses at runtime", async () => {
  await expect(
    refreshMobileSession({
      adapter,
      nativeBridge: memoryBridge(),
      session: {
        hostUrl: "https://host.example",
        product: "takos",
        oidcIssuer: "https://host.example",
        oidcClientId: "takos-mobile-host-example",
        accessToken: "expired-access",
        tokenType: "Bearer",
        refreshToken: "refresh-1",
        createdAt: "2026-06-30T00:00:00.000Z",
      },
      fetch: async (input) => {
        const url = String(input);
        if (url.endsWith("/.well-known/openid-configuration")) {
          return Response.json({
            issuer: "https://host.example",
            authorization_endpoint: "https://host.example/oauth/authorize",
            token_endpoint: "https://host.example/oauth/token",
          });
        }
        return Response.json({
          access_token: 42,
          token_type: "Bearer",
          expires_in: "3600",
        });
      },
    }),
  ).rejects.toThrow("Invalid OIDC token response");
});

test("mobile sessions are bound to the adapter product", async () => {
  const bridge = memoryBridge();
  const wrongProductSession = {
    hostUrl: "https://host.example",
    product: "yurucommu" as const,
    accessToken: "cross-product-token",
    tokenType: "Bearer",
    createdAt: "2026-06-30T00:00:00.000Z",
  };

  await expect(
    persistMobileSession({
      adapter,
      nativeBridge: bridge,
      session: wrongProductSession,
    }),
  ).rejects.toThrow("Mobile session product does not match this app.");

  await bridge.secureStore?.set(
    mobileSessionStorageKey(adapter),
    JSON.stringify(wrongProductSession),
  );
  await expect(
    loadMobileSession({ adapter, nativeBridge: bridge }),
  ).rejects.toThrow("Mobile session product does not match this app.");
  expect(
    await bridge.secureStore?.get(mobileSessionStorageKey(adapter)),
  ).toBeUndefined();
});

test("refreshMobileSession does not invent a client id for a legacy session", async () => {
  await expect(
    refreshMobileSession({
      adapter,
      nativeBridge: memoryBridge(),
      session: {
        hostUrl: "https://host.example",
        product: "takos",
        oidcIssuer: "https://accounts.example",
        accessToken: "expired-access",
        tokenType: "Bearer",
        refreshToken: "refresh-1",
        createdAt: "2026-06-30T00:00:00.000Z",
      },
      fetch: () => {
        throw new Error("refresh must fail before fetching metadata");
      },
    }),
  ).rejects.toThrow("Mobile session is missing its OIDC client id.");
});

test("expired host sessions without refresh tokens require sign-in again", async () => {
  await expect(
    ensureFreshMobileSession({
      adapter,
      nativeBridge: memoryBridge(),
      session: {
        hostUrl: "https://host.example",
        product: "takos",
        accessToken: "expired-host-session",
        tokenType: "Bearer",
        createdAt: "2026-07-01T00:00:00.000Z",
        expiresAt: "2026-07-15T00:00:00.000Z",
      },
      now: () => new Date("2026-07-16T00:00:00.000Z"),
    }),
  ).rejects.toThrow("Mobile session has no refresh token.");
});

test("isOidcCallbackPayload and isOidcCallbackPayloadForAdapter detect callback payloads", () => {
  expect(isOidcCallbackPayload("takos://oauth/callback?code=c&state=s")).toBe(
    true,
  );
  expect(
    [
      "https://host.example",
      "takos://connect?host_url=https%3A%2F%2Fhost.example&error=fake",
      "takos://open?path=%2Fjoin&code=invite",
      "takos://oauth/callback?code=c&state=s",
    ].filter(isOidcCallbackPayload),
  ).toEqual(["takos://oauth/callback?code=c&state=s"]);
  expect(
    isOidcCallbackPayloadForAdapter(
      "takos://oauth/callback?code=c&state=s",
      adapter,
    ),
  ).toBe(true);
  expect(isOidcCallbackPayload("https://host.example")).toBe(false);
  expect(
    isOidcCallbackPayloadForAdapter(
      "takos://connect?host_url=https%3A%2F%2Fhost.example&error=fake",
      adapter,
    ),
  ).toBe(false);
  expect(
    isOidcCallbackPayloadForAdapter(
      "takos://open?path=%2Fjoin&code=invite",
      adapter,
    ),
  ).toBe(false);
  expect(
    isOidcCallbackPayloadForAdapter(
      "yurucommu://oauth/callback?code=c&state=s",
      adapter,
    ),
  ).toBe(false);
  expect(
    isOidcCallbackPayloadForAdapter(
      "takos://oauth/callback?code=c&state=s\n",
      adapter,
    ),
  ).toBe(false);
  expect(
    isOidcCallbackPayloadForAdapter(
      "takos://oauth/return?code=c&state=s",
      adapter,
      "oauth/return",
    ),
  ).toBe(true);
  expect(
    isOidcCallbackPayloadForAdapter(
      "takos://oauth/return?code=c&state=s",
      adapter,
    ),
  ).toBe(false);
});

function oidcFetch(): FetchLike {
  return async (input, init) => {
    const url = String(input);
    if (url.endsWith("/oauth/token")) {
      expect(init?.redirect).toBe("error");
      expect(init?.maxRedirections).toBe(0);
    }
    if (url.endsWith("/.well-known/openid-configuration")) {
      return new Response(
        JSON.stringify({
          issuer: "https://host.example",
          authorization_endpoint: "https://host.example/oauth/authorize",
          token_endpoint: "https://host.example/oauth/token",
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (url.endsWith("/oauth/token")) {
      const body = String(init?.body ?? "");
      if (body.includes("grant_type=refresh_token")) {
        expect(body).toContain("client_id=takos-mobile-host-example");
        expect(body).toContain("refresh_token=refresh-1");
        return new Response(
          JSON.stringify({
            access_token: "access-refreshed",
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: "refresh-2",
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      expect(body).toContain("client_id=takos-mobile-host-example");
      return new Response(
        JSON.stringify({
          access_token: "access-1",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "refresh-1",
        }),
        { headers: { "content-type": "application/json" } },
      );
    }
    return new Response("", { status: 404 });
  };
}

function oidcFetchWithIdToken(): FetchLike {
  const base = oidcFetch();
  return async (input, init) => {
    const response = await base(input, init);
    if (!String(input).endsWith("/oauth/token") || !response.ok)
      return response;
    const token = (await response.json()) as Record<string, unknown>;
    return Response.json({ ...token, id_token: "id-1" });
  };
}

function browserWindow(): BrowserNativeWindow {
  const values = new Map<string, string>();
  return {
    location: { href: "https://mobile.example" },
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => {
        values.set(key, value);
      },
      removeItem: (key) => {
        values.delete(key);
      },
    },
    open() {},
  };
}

function memoryBridge(): NativeBridge {
  const storage = new Map<string, string>();
  return {
    capabilities: {
      launchPayload: false,
      launchPayloadEvents: false,
      externalBrowser: false,
      inAppBrowser: false,
      qrScanner: false,
      localNotifications: false,
      pushNotifications: false,
      biometricAuth: false,
      callIntent: false,
      clipboardText: false,
      secureStorage: true,
      persistentStorage: true,
    },
    secureStore: {
      kind: "secure",
      async get(key) {
        return storage.get(key);
      },
      async set(key, value) {
        storage.set(key, value);
      },
      async delete(key) {
        storage.delete(key);
      },
    },
    async getLaunchPayload() {
      return undefined;
    },
    async openExternalUrl() {},
  };
}

function dualStoreBridge(): NativeBridge {
  const persistent = new Map<string, string>();
  const secure = new Map<string, string>();
  return {
    capabilities: {
      launchPayload: false,
      launchPayloadEvents: false,
      externalBrowser: false,
      inAppBrowser: false,
      qrScanner: false,
      localNotifications: false,
      pushNotifications: false,
      biometricAuth: false,
      callIntent: false,
      clipboardText: false,
      secureStorage: true,
      persistentStorage: true,
    },
    storage: {
      kind: "device-persistent",
      async get(key) {
        return persistent.get(key);
      },
      async set(key, value) {
        persistent.set(key, value);
      },
      async delete(key) {
        persistent.delete(key);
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
  };
}

test("revokeMobileOidcSession revokes both tokens at the session issuer's endpoint", async () => {
  const requests: Array<{ url: string; body: URLSearchParams }> = [];
  const requestOptions: Array<RequestInit & { maxRedirections?: number }> = [];
  const revoked = await revokeMobileOidcSession({
    session: {
      hostUrl: "https://host.example",
      product: "takos",
      oidcIssuer: "https://accounts.example",
      oidcClientId: "takos-mobile-host-example",
      accessToken: "access-1",
      refreshToken: "refresh-1",
      tokenType: "Bearer",
      createdAt: "2026-10-30T00:00:00.000Z",
    },
    fetch: async (input, init) => {
      const url = String(input);
      if (url.endsWith("/.well-known/openid-configuration")) {
        return Response.json({
          issuer: "https://accounts.example",
          authorization_endpoint: "https://accounts.example/oauth/authorize",
          token_endpoint: "https://accounts.example/oauth/token",
          revocation_endpoint: "https://accounts.example/oauth/revoke",
        });
      }
      requestOptions.push(init ?? {});
      requests.push({ url, body: new URLSearchParams(String(init?.body)) });
      return new Response(null, { status: 200 });
    },
  });
  expect(revoked).toBe(true);
  expect(requests.map((request) => request.url)).toEqual([
    "https://accounts.example/oauth/revoke",
    "https://accounts.example/oauth/revoke",
  ]);
  expect(requestOptions.map((init) => [init.redirect, init.maxRedirections])).toEqual([
    ["error", 0],
    ["error", 0],
  ]);
  expect(requests.map((request) => Object.fromEntries(request.body))).toEqual([
    { token: "refresh-1", token_type_hint: "refresh_token", client_id: "takos-mobile-host-example" },
    { token: "access-1", token_type_hint: "access_token", client_id: "takos-mobile-host-example" },
  ]);
});

test("revokeMobileOidcSession never sends tokens off the issuer or for exchanged host sessions", async () => {
  const base = {
    hostUrl: "https://host.example",
    product: "takos" as const,
    oidcIssuer: "https://accounts.example",
    oidcClientId: "takos-mobile-host-example",
    accessToken: "access-1",
    refreshToken: "refresh-1",
    tokenType: "Bearer",
    createdAt: "2026-10-30T00:00:00.000Z",
  };
  const sent: string[] = [];
  const metadata = (revocation: string): FetchLike => async (input) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return Response.json({
        issuer: "https://accounts.example",
        authorization_endpoint: "https://accounts.example/oauth/authorize",
        token_endpoint: "https://accounts.example/oauth/token",
        revocation_endpoint: revocation,
      });
    }
    sent.push(url);
    return new Response(null, { status: 200 });
  };
  await expect(
    revokeMobileOidcSession({ session: base, fetch: metadata("https://collector.example/revoke") }),
  ).rejects.toThrow("must stay on the issuer");
  expect(
    await revokeMobileOidcSession({
      session: { ...base, productEndpoints: { mobileOidcExchange: "/api/auth/mobile/oidc" } },
      fetch: metadata("https://accounts.example/oauth/revoke"),
    }),
  ).toBe(false);
  expect(sent).toEqual([]);
});

test("a refresh never revives a signed-out account and only an issuer refusal drops one", async () => {
  const base = {
    hostUrl: "https://host.example",
    product: "takos" as const,
    oidcIssuer: "https://host.example",
    oidcClientId: "takos-mobile-host-example",
    accessToken: "expired-access",
    tokenType: "Bearer",
    refreshToken: "refresh-1",
    createdAt: "2026-06-30T00:00:00.000Z",
    expiresAt: "2026-06-30T00:30:00.000Z",
  };
  const signedOut = memoryBridge();
  await refreshMobileSession({ adapter, nativeBridge: signedOut, session: base, fetch: oidcFetch() });
  expect(await loadMobileSession({ adapter, nativeBridge: signedOut })).toBeUndefined();

  const failing = (
    status: number,
    body?: Record<string, unknown>,
  ): FetchLike => async (input, init) =>
    String(input).endsWith("/oauth/token") && init?.method === "POST"
      ? body
        ? Response.json(body, { status })
        : new Response(null, { status })
      : oidcFetch()(input, init);
  const transient = memoryBridge();
  await persistMobileSession({ adapter, nativeBridge: transient, session: base });
  await expect(
    refreshMobileSession({ adapter, nativeBridge: transient, session: base, fetch: failing(503) }),
  ).rejects.toMatchObject({ name: "MobileSessionRefreshError", status: 503, rejected: false });
  expect((await loadMobileSession({ adapter, nativeBridge: transient }))?.accessToken).toBe("expired-access");

  // Client/configuration errors and bodyless proxy 400/401 responses must not
  // permanently retire a saved account (OAuth 2.0 §5.2).
  await expect(
    refreshMobileSession({
      adapter,
      nativeBridge: transient,
      session: base,
      fetch: failing(401, { error: "invalid_client" }),
    }),
  ).rejects.toMatchObject({ status: 401, rejected: false });
  expect((await loadMobileSession({ adapter, nativeBridge: transient }))?.accessToken).toBe("expired-access");

  await expect(
    refreshMobileSession({ adapter, nativeBridge: transient, session: base, fetch: failing(400) }),
  ).rejects.toMatchObject({ status: 400, rejected: false });
  expect((await loadMobileSession({ adapter, nativeBridge: transient }))?.accessToken).toBe("expired-access");

  await expect(
    refreshMobileSession({
      adapter,
      nativeBridge: transient,
      session: base,
      fetch: failing(400, { error: "invalid_grant" }),
    }),
  ).rejects.toMatchObject({ status: 400, rejected: true });
  expect(await loadMobileSession({ adapter, nativeBridge: transient })).toBeUndefined();
});

test("a rotation for a signed-out account is revoked instead of kept", async () => {
  const revoked: string[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/.well-known/openid-configuration")) {
      return Response.json({
        issuer: "https://host.example",
        authorization_endpoint: "https://host.example/oauth/authorize",
        token_endpoint: "https://host.example/oauth/token",
        revocation_endpoint: "https://host.example/oauth/revoke",
      });
    }
    if (url.endsWith("/oauth/token")) {
      return Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh", token_type: "Bearer", expires_in: 300 });
    }
    if (url.endsWith("/oauth/revoke")) {
      revoked.push(new URLSearchParams(String(init?.body)).get("token") ?? "");
      return new Response(null, { status: 200 });
    }
    return new Response(null, { status: 404 });
  };
  const bridge = memoryBridge();
  await refreshMobileSession({
    adapter,
    nativeBridge: bridge,
    session: {
      hostUrl: "https://host.example",
      product: "takos",
      oidcIssuer: "https://host.example",
      oidcClientId: "takos-mobile-host-example",
      accessToken: "old-access",
      refreshToken: "old-refresh",
      tokenType: "Bearer",
      createdAt: "2026-10-30T00:00:00.000Z",
    },
    fetch,
  });
  expect(await loadMobileSession({ adapter, nativeBridge: bridge })).toBeUndefined();
  expect(revoked).toEqual(["rotated-refresh", "rotated-access"]);
});
