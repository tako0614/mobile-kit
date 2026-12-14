import { expect, test } from "bun:test";
import {
  appendTakosumiAppHandoff,
  createTakosumiAppConnectHref,
  createTakosumiAppHandoffUrl,
  createTakosumiAppInstallScheme,
  isSafeLinkHref,
  parseTakosumiAppHandoffNonce,
  parseTakosumiAppInstallScheme,
  parseTakosumiAppReturnUri,
  parseTakosumiInstallHandoffUrl,
  requireTakosumiAppHandoffNonce,
  takosumiAppHandoffFromSearch,
} from "../../src/contract/app-handoff.ts";

// Codex finding 768f98d2 (unsafe app handoff return_uri can create JavaScript
// hrefs), fixed in takosumi/contract/app-handoff.ts. This file is a VENDORED
// COPY of that contract consumed by all four mobile shells, so it carried the
// same bug: the authority form of a script-capable scheme survives URL parsing —
// `javascript://x/%0Aalert(1)//` keeps `javascript:` as its protocol, and the
// connect payload appended after it lands behind the `//` line comment, so a
// click executes in the host origin.

test("a javascript: return_uri in authority form is rejected", () => {
  expect(
    parseTakosumiAppReturnUri("javascript://x/%0Aalert(1)//"),
  ).toBeUndefined();
});

test("every script-capable scheme is rejected as a return_uri", () => {
  for (
    const raw of [
      "javascript://x/%0Aalert(1)//",
      "data://x/,alert(1)",
      "vbscript://x/msgbox(1)",
      "blob://x/y",
      "file://host/etc/passwd",
      "about://x/blank",
      "filesystem://x/temporary/y",
      "view-source://x/y",
    ]
  ) {
    expect(parseTakosumiAppReturnUri(raw)).toBeUndefined();
  }
});

test("a client custom scheme still works", () => {
  expect(parseTakosumiAppReturnUri("notesapp://connect")).toBe(
    "notesapp://connect",
  );
});

test("isSafeLinkHref fails closed but keeps ordinary links", () => {
  expect(isSafeLinkHref("javascript://x/%0Aalert(1)//")).toBe(false);
  expect(isSafeLinkHref("JavaScript:alert(1)")).toBe(false);
  expect(isSafeLinkHref("")).toBe(false);
  expect(isSafeLinkHref(undefined)).toBe(false);

  expect(isSafeLinkHref("/settings")).toBe(true);
  expect(isSafeLinkHref("https://example.test/x")).toBe(true);
  expect(isSafeLinkHref("notesapp://connect")).toBe(true);
});

test("handoff_nonce validation enforces 16..128 URL-safe characters", () => {
  const valid = "AbCdEf0123456789._-xyz";
  expect(parseTakosumiAppHandoffNonce(valid)).toBe(valid);
  expect(requireTakosumiAppHandoffNonce(valid)).toBe(valid);
  expect(parseTakosumiAppHandoffNonce("a".repeat(16))).toBe("a".repeat(16));
  expect(parseTakosumiAppHandoffNonce("a".repeat(128))).toBe("a".repeat(128));

  for (const invalid of [
    "",
    "too-short-15chr",
    "a".repeat(129),
    "has space inside 1234",
    "bad/char/0123456789",
    "bad?char=0123456789",
    "newline\n0123456789ab",
    " leading-space-01234",
  ]) {
    expect(parseTakosumiAppHandoffNonce(invalid)).toBeUndefined();
    expect(() => requireTakosumiAppHandoffNonce(invalid)).toThrow(
      "handoff_nonce is invalid",
    );
  }
});

test("handoff_nonce survives search, append, install URL, scheme, and connect href", () => {
  const nonce = "nonce_0123456789ABCDEF";
  const installUrl = createTakosumiAppHandoffUrl({
    baseUrl: "https://app.takosumi.com/install",
    git: "https://github.com/takos-inc/yurucommu.git",
    sourcePath: "apps/web",
    path: "deploy/takoform-edge-v1",
    product: "yurucommu",
    returnUri: "yurucommu://connect",
    handoffNonce: nonce,
  });
  const parsedUrl = new URL(installUrl);
  expect(parsedUrl.searchParams.get("sourcePath")).toBe("apps/web");
  expect(parsedUrl.searchParams.get("path")).toBe("deploy/takoform-edge-v1");
  expect(parsedUrl.searchParams.get("handoff_nonce")).toBe(nonce);

  const handoff = takosumiAppHandoffFromSearch(parsedUrl.search);
  expect(handoff).toEqual({
    product: "yurucommu",
    returnUri: "yurucommu://connect",
    handoffNonce: nonce,
  });

  const appended = appendTakosumiAppHandoff("/new?git=x", handoff);
  expect(new URL(`https://example.test${appended}`).searchParams.get("handoff_nonce")).toBe(nonce);

  const connectHref = createTakosumiAppConnectHref({
    handoff: handoff!,
    hostUrl: "https://commu.example/feed",
    runId: "run_1",
    capsuleId: "cap_1",
  });
  expect(connectHref).toBe(
    `yurucommu://connect?host_url=https%3A%2F%2Fcommu.example&product=yurucommu&run_id=run_1&capsule_id=cap_1&handoff_nonce=${nonce}`,
  );

  const scheme = createTakosumiAppInstallScheme({
    git: "https://github.com/takos-inc/yurucommu.git",
    path: "deploy/takoform-edge-v1",
    product: "yurucommu",
    returnUri: "yurucommu://connect",
    handoffNonce: nonce,
  });
  expect(parseTakosumiAppInstallScheme(scheme)).toEqual({
    git: "https://github.com/takos-inc/yurucommu.git",
    path: "deploy/takoform-edge-v1",
    product: "yurucommu",
    returnUri: "yurucommu://connect",
    handoffNonce: nonce,
  });
});

test("handoff_nonce requires product and return_uri and fails closed when malformed", () => {
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "https://app.takosumi.com/install",
      git: "https://github.com/takos-inc/yurucommu.git",
      handoffNonce: "nonce_0123456789ABCDEF",
    }),
  ).toThrow("handoff_nonce requires product and return_uri");

  expect(
    takosumiAppHandoffFromSearch(
      "?product=yurucommu&return_uri=yurucommu%3A%2F%2Fconnect&handoff_nonce=short",
    ),
  ).toBeUndefined();

  // Duplicated handoff parameters must fail closed (parity with takosumi).
  for (const duplicated of [
    "?product=yurucommu&product=takos&return_uri=yurucommu%3A%2F%2Fconnect",
    "?product=yurucommu&return_uri=yurucommu%3A%2F%2Fconnect&return_uri=takos%3A%2F%2Fconnect",
    "?product=yurucommu&return_uri=yurucommu%3A%2F%2Fconnect&handoff_nonce=nonce_0123456789ABCDEF&handoff_nonce=nonce_FEDCBA9876543210",
  ]) {
    expect(takosumiAppHandoffFromSearch(duplicated), duplicated).toBeUndefined();
  }

  expect(
    createTakosumiAppConnectHref({
      handoff: {
        product: "yurucommu",
        returnUri: "yurucommu://connect",
        handoffNonce: "bad!",
      },
      hostUrl: "https://commu.example",
    }),
  ).toBeUndefined();
});

test("parseTakosumiInstallHandoffUrl accepts HTTPS /install and takosumi://install with strict whitelist", () => {
  const nonce = "nonce_0123456789ABCDEF";
  const universal = parseTakosumiInstallHandoffUrl(
    `https://app.takosumi.com/install?git=https%3A%2F%2Fgithub.com%2Ftakos-inc%2Fyurucommu.git&path=deploy%2Ftakoform-edge-v1&product=yurucommu&return_uri=yurucommu%3A%2F%2Fconnect&handoff_nonce=${nonce}`,
  );
  expect(universal).toEqual({
    targetHostUrl: "https://app.takosumi.com",
    git: "https://github.com/takos-inc/yurucommu.git",
    path: "deploy/takoform-edge-v1",
    product: "yurucommu",
    returnUri: "yurucommu://connect",
    handoffNonce: nonce,
    installPath: `/install?git=https%3A%2F%2Fgithub.com%2Ftakos-inc%2Fyurucommu.git&path=deploy%2Ftakoform-edge-v1&product=yurucommu&return_uri=yurucommu%3A%2F%2Fconnect&handoff_nonce=${nonce}`,
  });

  const customScheme = parseTakosumiInstallHandoffUrl(
    `takosumi://install?git=https%3A%2F%2Fgithub.com%2Ftakos-inc%2Ftakos.git&path=deploy%2Ftakoform-edge-v1&product=takos&return_uri=takos%3A%2F%2Fconnect&handoff_nonce=${nonce}`,
  );
  expect(customScheme).toEqual({
    git: "https://github.com/takos-inc/takos.git",
    path: "deploy/takoform-edge-v1",
    product: "takos",
    returnUri: "takos://connect",
    handoffNonce: nonce,
    installPath: `/install?git=https%3A%2F%2Fgithub.com%2Ftakos-inc%2Ftakos.git&path=deploy%2Ftakoform-edge-v1&product=takos&return_uri=takos%3A%2F%2Fconnect&handoff_nonce=${nonce}`,
  });

  for (const rejected of [
    "http://app.takosumi.com/install?git=https://github.com/acme/app.git",
    "https://app.takosumi.com/new?git=https://github.com/acme/app.git",
    "https://user:pass@app.takosumi.com/install?git=https://github.com/acme/app.git",
    "https://app.takosumi.com/install?git=https://github.com/acme/app.git#frag",
    "https://app.takosumi.com/install?git=https://github.com/acme/app.git&unknown=1",
    "https://app.takosumi.com/install?git=https://github.com/acme/a.git&git=https://github.com/acme/b.git",
    "https://app.takosumi.com/install?git=https://github.com/acme/app.git&source=src_1",
    "https://app.takosumi.com/install?product=takos&return_uri=takos://connect",
    "https://app.takosumi.com/install?git=https://github.com/acme/app.git&handoff_nonce=nonce_0123456789ABCDEF",
    "https://app.takosumi.com/install?git=https://github.com/acme/app.git&product=takos&return_uri=javascript://x/%0Aalert(1)//",
    "https://app.takosumi.com/install?git=https://github.com/acme/app.git&path=../escape",
    "takosumi://app?url=https%3A%2F%2Fapp.example%2F",
    "takosumi://install/extra?git=https://github.com/acme/app.git",
  ]) {
    expect(parseTakosumiInstallHandoffUrl(rejected), rejected).toBeUndefined();
  }
});

test("parseTakosumiAppReturnUri rejects dangerous OS, browser, and self-loop schemes", () => {
  for (const unsafe of [
    "intent://connect#Intent;scheme=yurucommu;end",
    "content://com.example.provider/data",
    "mailto://user@example.com",
    "tel://123456",
    "sms://123456",
    "itms-apps://apps.apple.com/app/id123",
    "market://details?id=com.example",
    "takosumi://connect",
    "web+takosumi://install",
    "ftp://example.com/connect",
    "ws://example.com/connect",
    "wss://example.com/connect",
    "notesapp://connect\t",
    "notesapp://connect\u001f",
  ]) {
    expect(parseTakosumiAppReturnUri(unsafe), unsafe).toBeUndefined();
  }
});

test("createTakosumiAppHandoffUrl enforces secure baseUrl without credentials or fragments", () => {
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "javascript://x/%0Aalert(1)//",
      git: "https://github.com/acme/app.git",
    }),
  ).toThrow("must use https");
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "http://evil.example/install",
      git: "https://github.com/acme/app.git",
    }),
  ).toThrow("must use https");
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "https://user:pass@app.takosumi.com/install",
      git: "https://github.com/acme/app.git",
    }),
  ).toThrow("baseUrl is invalid");
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "https://app.takosumi.com/install#frag",
      git: "https://github.com/acme/app.git",
    }),
  ).toThrow("baseUrl is invalid");
  expect(
    new URL(
      createTakosumiAppHandoffUrl({
        baseUrl: "http://127.0.0.1:8787/install",
        git: "https://github.com/acme/app.git",
      }),
    ).origin,
  ).toBe("http://127.0.0.1:8787");
});

test("createTakosumiAppConnectHref rejects credentialed hostUrl and control-bearing metadata", () => {
  const handoff = { product: "yurucommu", returnUri: "yurucommu://connect" };
  expect(
    createTakosumiAppConnectHref({
      handoff,
      hostUrl: "https://user:secret@commu.example",
    }),
  ).toBeUndefined();
  expect(
    createTakosumiAppConnectHref({
      handoff,
      hostUrl: "https://commu.example",
      runId: "run_1\nforged",
    }),
  ).toBeUndefined();
  expect(
    createTakosumiAppConnectHref({
      handoff,
      hostUrl: "https://commu.example",
      capsuleId: "cap_" + "a".repeat(300),
    }),
  ).toBeUndefined();
  expect(
    createTakosumiAppConnectHref({
      handoff,
      hostUrl: "https://commu.example",
      setupTicket: "あ".repeat(480),
    }),
  ).toBeUndefined();
  expect(() =>
    createTakosumiAppHandoffUrl({
      baseUrl: "https://app.takosumi.com/install",
      git: "https://github.com/acme/app.git",
      name: "あ".repeat(480),
    }),
  ).toThrow("too long");
  expect(() =>
    createTakosumiAppInstallScheme({
      git: "https://github.com/acme/app.git",
      name: "あ".repeat(480),
    }),
  ).toThrow("too long");
});
