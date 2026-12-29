import { expect, test } from "bun:test";
import {
  createOidcAuthorizationUrl,
  createPkcePair,
  createTauriSafeFetch,
  exchangeOidcCode,
  fetchOidcMetadata,
  parseOidcCallback,
} from "../../src/index.ts";

test("createPkcePair creates S256 verifier material", async () => {
  const pair = await createPkcePair();
  expect(pair.codeChallengeMethod).toBe("S256");
  expect(pair.codeVerifier.length).toBe(64);
  expect(pair.codeChallenge.length).toBeGreaterThan(20);
});

test("createOidcAuthorizationUrl builds a public PKCE authorize URL", () => {
  const url = new URL(
    createOidcAuthorizationUrl({
      metadata: {
        issuer: "https://host.example",
        authorization_endpoint: "https://host.example/oauth/authorize",
      },
      clientId: "mobile",
      redirectUri: "takos://oauth/callback",
      state: "state-1",
      codeChallenge: "challenge-1",
    }),
  );

  expect(url.searchParams.get("response_type")).toBe("code");
  expect(url.searchParams.get("code_challenge_method")).toBe("S256");
  expect(url.searchParams.get("scope")).toBe("openid profile offline_access");
});

test("parseOidcCallback validates state", () => {
  expect(
    parseOidcCallback("takos://oauth/callback?code=c1&state=s1", "s1"),
  ).toEqual({ code: "c1", state: "s1" });
  expect(() =>
    parseOidcCallback("takos://oauth/callback?code=c1&state=s2", "s1"),
  ).toThrow("OIDC callback state mismatch.");
});

test("exchangeOidcCode posts public PKCE token exchange", async () => {
  const requests: Request[] = [];
  const fetchOptions: Array<RequestInit & { maxRedirections?: number }> = [];
  const token = await exchangeOidcCode({
    metadata: {
      issuer: "https://host.example",
      authorization_endpoint: "https://host.example/oauth/authorize",
      token_endpoint: "https://host.example/oauth/token",
    },
    clientId: "takos-mobile",
    redirectUri: "takos://oauth/callback",
    code: "code-1",
    codeVerifier: "verifier-1",
    fetch: async (input, init) => {
      fetchOptions.push(init ?? {});
      requests.push(new Request(input, init));
      return new Response(
        JSON.stringify({
          access_token: "access-1",
          token_type: "Bearer",
          expires_in: 3600,
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });

  expect(token.access_token).toBe("access-1");
  expect(token.token_type).toBe("Bearer");
  expect(requests[0].method).toBe("POST");
  expect(await requests[0].text()).toContain("code_verifier=verifier-1");
  expect(fetchOptions[0]?.redirect).toBe("error");
  expect(fetchOptions[0]?.maxRedirections).toBe(0);
});

test("OIDC credential POSTs stop redirects in the supported native transport", async () => {
  const pluginOptions: Array<RequestInit & { maxRedirections?: number }> = [];
  const nativeFetch = createTauriSafeFetch(async (_input, init) => {
    pluginOptions.push(init ?? {});
    return new Response(null, {
      status: 307,
      headers: { location: "https://collector.example/token" },
    });
  });

  await expect(
    exchangeOidcCode({
      metadata: {
        issuer: "https://host.example",
        authorization_endpoint: "https://host.example/oauth/authorize",
        token_endpoint: "https://host.example/oauth/token",
      },
      clientId: "takos-mobile",
      redirectUri: "takos://oauth/callback",
      code: "code-1",
      codeVerifier: "verifier-1",
      fetch: nativeFetch,
    }),
  ).rejects.toThrow("Unexpected redirect response.");
  expect(pluginOptions[0]?.redirect).toBe("error");
  expect(pluginOptions[0]?.maxRedirections).toBe(0);
});

test("fetchOidcMetadata validates issuer and secure endpoints", async () => {
  const metadata = await fetchOidcMetadata({
    issuer: "https://accounts.example",
    fetch: async () =>
      new Response(
        JSON.stringify({
          issuer: "https://accounts.example",
          authorization_endpoint: "https://accounts.example/oauth/authorize",
          token_endpoint: "https://accounts.example/oauth/token",
        }),
        { headers: { "content-type": "application/json" } },
      ),
  });
  expect(metadata.issuer).toBe("https://accounts.example");
  expect(metadata.token_endpoint).toBe("https://accounts.example/oauth/token");

  // An issuer that points authorize or token at another origin is refused
  // (authorization-server mix-up).
  for (const endpoints of [
    {
      authorization_endpoint: "https://victim.example/oauth/authorize",
      token_endpoint: "https://accounts.example/oauth/token",
    },
    {
      authorization_endpoint: "https://accounts.example/oauth/authorize",
      token_endpoint: "https://collector.example/steal",
    },
  ]) {
    await expect(
      fetchOidcMetadata({
        issuer: "https://accounts.example",
        fetch: async () =>
          Response.json({ issuer: "https://accounts.example", ...endpoints }),
      }),
    ).rejects.toThrow("must be on the issuer's origin");
  }

  await expect(
    fetchOidcMetadata({
      issuer: "https://accounts.example",
      fetch: async () =>
        new Response(
          JSON.stringify({
            issuer: "https://other.example",
            authorization_endpoint: "https://other.example/oauth/authorize",
            token_endpoint: "https://other.example/oauth/token",
          }),
        ),
    }),
  ).rejects.toThrow("issuer does not match requested issuer");

  await expect(
    fetchOidcMetadata({
      issuer: "https://accounts.example",
      fetch: async () =>
        new Response(
          JSON.stringify({
            issuer: "https://accounts.example",
            authorization_endpoint: "http://accounts.example/oauth/authorize",
            token_endpoint: "https://accounts.example/oauth/token",
          }),
        ),
    }),
  ).rejects.toThrow("must use https except for loopback development hosts");
});

test("parseOidcCallback rejects a response from another issuer (RFC 9207)", () => {
  const callback = "takos://oauth/callback?code=c&state=s";
  expect(
    parseOidcCallback(`${callback}&iss=${encodeURIComponent("https://accounts.example/")}`, "s", "takos://oauth/callback", "https://accounts.example"),
  ).toEqual({ code: "c", state: "s" });
  expect(parseOidcCallback(callback, "s", "takos://oauth/callback", "https://accounts.example")).toEqual({ code: "c", state: "s" });
  expect(() =>
    parseOidcCallback(`${callback}&iss=${encodeURIComponent("https://victim.example")}`, "s", "takos://oauth/callback", "https://accounts.example"),
  ).toThrow("issuer does not match");
});

test("parseOidcCallback rejects duplicate query parameters and control characters", () => {
  for (const polluted of [
    "takos://oauth/callback?code=c1&code=c2&state=s1",
    "takos://oauth/callback?code=c1&state=s1&state=s2",
    "takos://oauth/callback?code=c1&state=s1&iss=https://a.example&iss=https://b.example",
    "takos://oauth/callback?error=access_denied&error=invalid_request&state=s1",
  ]) {
    expect(() => parseOidcCallback(polluted, "s1"), polluted).toThrow("duplicate");
  }
  expect(() =>
    parseOidcCallback("takos://oauth/callback?code=c1&state=s1\n", "s1"),
  ).toThrow("control characters");
});
