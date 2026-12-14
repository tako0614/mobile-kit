import { expect, test } from "bun:test";
import {
  constantTimeStringEqual,
  createHandoffNonce,
  createMobileConnectUrl,
  createMobileHostRouteUrl,
  createTakosumiHostCenterUrl,
  hostEndpoint,
  isLoopbackHostUrl,
  normalizeHostCenterInstallUrl,
  normalizeHostUrl,
  requireSecureWebUrl,
  TAKOSUMI_APP_HANDOFF_NONCE_PATTERN,
} from "../../src/index.ts";

test("normalizeHostUrl canonicalizes host origins", () => {
  expect(normalizeHostUrl("example.com/path?x=1")).toBe("https://example.com");
  expect(normalizeHostUrl("http://localhost:8787/a")).toBe(
    "http://localhost:8787",
  );
});

test("normalizeHostUrl requires HTTPS outside loopback development", () => {
  expect(() => normalizeHostUrl("http://workspace.example")).toThrow(
    "must use https except for loopback development hosts",
  );
  expect(() => normalizeHostUrl("http://192.168.1.20:8787")).toThrow(
    "must use https except for loopback development hosts",
  );
  expect(() => normalizeHostUrl("https://user:secret@host.example")).toThrow(
    "must not include credentials",
  );
  expect(normalizeHostUrl("http://127.0.0.1:8787/path")).toBe(
    "http://127.0.0.1:8787",
  );
});

test("hostEndpoint rejects cross-origin absolute endpoints", () => {
  expect(hostEndpoint("https://host.example", "/api/auth/me")).toBe(
    "https://host.example/api/auth/me",
  );
  expect(
    hostEndpoint(
      "https://host.example/base",
      "https://host.example/api/notifications/pushers",
    ),
  ).toBe("https://host.example/api/notifications/pushers");
  expect(() =>
    hostEndpoint("https://host.example", "https://evil.example/api"),
  ).toThrow("Host endpoint must stay on the connected host.");
});

test("createTakosumiHostCenterUrl points at Host Center entry", () => {
  expect(
    createTakosumiHostCenterUrl({
      hostCenterUrl: "https://operator.example/install",
      product: "notes-app",
      source: {
        git: "https://github.com/acme/notes.git",
        ref: "main",
        path: "deploy/opentofu",
      },
      returnUri: "notesapp://connect",
    }),
  ).toBe(
    "https://operator.example/install?product=notes-app&return_uri=notesapp%3A%2F%2Fconnect&git=https%3A%2F%2Fgithub.com%2Facme%2Fnotes.git&ref=main&path=deploy%2Fopentofu",
  );
  expect(() =>
    createTakosumiHostCenterUrl({
      hostCenterUrl: "https://operator.example/install",
      product: "bad/product",
      source: { git: "https://github.com/acme/notes.git" },
      returnUri: "notesapp://connect",
    }),
  ).toThrow("Host Center product key is invalid.");
});

test("createMobileConnectUrl carries only host, product, and setup ticket", () => {
  const url = createMobileConnectUrl({
    scheme: "takos",
    hostUrl: "https://host.example/path",
    product: "takos",
    setupTicket: "ticket-1",
  });
  expect(url).toBe(
    "takos://connect?host_url=https%3A%2F%2Fhost.example&product=takos&setup_ticket=ticket-1",
  );
});

test("createMobileHostRouteUrl opens only same-origin host routes", () => {
  const session = {
    hostUrl: "https://host.example/base",
    product: "takos" as const,
    oidcIssuer: "https://host.example",
    accessToken: "token",
    tokenType: "Bearer",
    createdAt: "2026-06-30T00:00:00.000Z",
  };

  expect(
    createMobileHostRouteUrl(session, "/notifications?filter=unread"),
  ).toBe("https://host.example/notifications?filter=unread");
  expect(() => createMobileHostRouteUrl(session, "notifications")).toThrow(
    "absolute same-origin path",
  );
  expect(() => createMobileHostRouteUrl(session, "//evil.example")).toThrow(
    "absolute same-origin path",
  );
});

test("normalizeHostCenterInstallUrl enforces HTTPS-only origins normalized to /install", () => {
  expect(normalizeHostCenterInstallUrl("takosumi.example.com")).toBe(
    "https://takosumi.example.com/install",
  );
  expect(normalizeHostCenterInstallUrl("selfhost.example:8443")).toBe(
    "https://selfhost.example:8443/install",
  );
  expect(normalizeHostCenterInstallUrl("selfhost.example:8443/new?x=1")).toBe(
    "https://selfhost.example:8443/install",
  );
  expect(
    normalizeHostCenterInstallUrl("https://selfhost.example:8443/new?foo=1"),
  ).toBe("https://selfhost.example:8443/install");
  expect(() =>
    normalizeHostCenterInstallUrl("http://localhost:8787"),
  ).toThrow("must use https");
  expect(() =>
    normalizeHostCenterInstallUrl("javascript:alert(1)"),
  ).toThrow("must use https");
  expect(() =>
    normalizeHostCenterInstallUrl("https://user:pass@takosumi.example"),
  ).toThrow("must not include credentials");
  for (const withControl of [
    "https://takosumi.example\t/install",
    "https://takosumi.example/\u001f",
    "https://takosumi.example/\u007f",
  ]) {
    expect(() => normalizeHostCenterInstallUrl(withControl), withControl).toThrow(
      "control characters",
    );
  }
});

test("createHandoffNonce generates unique 32-char URL-safe tokens", () => {
  const first = createHandoffNonce();
  const second = createHandoffNonce();
  expect(first).toHaveLength(32);
  expect(first).toMatch(TAKOSUMI_APP_HANDOFF_NONCE_PATTERN);
  expect(second).toMatch(TAKOSUMI_APP_HANDOFF_NONCE_PATTERN);
  expect(first).not.toBe(second);
});

test("createTakosumiHostCenterUrl and createMobileConnectUrl carry handoff_nonce", () => {
  const nonce = "nonce_0123456789ABCDEF";
  const installHref = createTakosumiHostCenterUrl({
    hostCenterUrl: "https://operator.example/install",
    product: "yurucommu",
    source: {
      git: "https://github.com/takos-inc/yurucommu.git",
      path: "deploy/takoform-edge-v1",
    },
    returnUri: "yurucommu://connect",
    handoffNonce: nonce,
  });
  const parsed = new URL(installHref);
  expect(parsed.searchParams.get("path")).toBe("deploy/takoform-edge-v1");
  expect(parsed.searchParams.get("handoff_nonce")).toBe(nonce);

  const connectHref = createMobileConnectUrl({
    scheme: "yurucommu",
    hostUrl: "https://commu.example",
    product: "yurucommu",
    handoffNonce: nonce,
  });
  expect(connectHref).toBe(
    `yurucommu://connect?host_url=https%3A%2F%2Fcommu.example&product=yurucommu&handoff_nonce=${nonce}`,
  );
});

test("URL normalizers reject unsafe scheme-port confusion and embedded control characters", () => {
  for (const unsafe of [
    "javascript:1234",
    "data:8080",
    "file:80",
    "mailto:80",
    "intent:80",
    "vbscript:80",
  ]) {
    expect(() => normalizeHostUrl(unsafe), unsafe).toThrow("must use http or https");
    expect(() => normalizeHostCenterInstallUrl(unsafe), unsafe).toThrow(
      "must use https",
    );
  }
  for (const withControl of [
    "https://exam\nple.com",
    "https://host.example\t/path",
    "https://host.example/\u001f",
    "https://host.example/\u007f",
  ]) {
    expect(() => normalizeHostUrl(withControl), withControl).toThrow(
      "control characters",
    );
    expect(() => requireSecureWebUrl(withControl, "Test URL"), withControl).toThrow(
      "control characters",
    );
  }
  expect(isLoopbackHostUrl("http://localhost:8787")).toBe(true);
  expect(isLoopbackHostUrl("http://127.0.0.1:8787")).toBe(true);
  expect(isLoopbackHostUrl("http://[::1]:8787")).toBe(true);
  expect(isLoopbackHostUrl("https://app.localhost")).toBe(true);
  expect(isLoopbackHostUrl("https://host.example")).toBe(false);
  expect(isLoopbackHostUrl("http://192.168.1.1:8787")).toBe(false);
  expect(constantTimeStringEqual("abc123", "abc123")).toBe(true);
  expect(constantTimeStringEqual("abc123", "abc124")).toBe(false);
  expect(constantTimeStringEqual("abc", "abcd")).toBe(false);
  expect(() =>
    createMobileConnectUrl({
      scheme: "yurucommu",
      hostUrl: "https://commu.example",
      product: "yurucommu",
      setupTicket: "あ".repeat(480),
    }),
  ).toThrow("too long");
});
