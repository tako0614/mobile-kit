import { expect, test } from "bun:test";
import {
  classifyMobileError,
  parseMobileConnectInput,
  parseMobileConnectInputWithOptions,
  parseMobileRouteInput,
  parseTakosumiConnectCallback,
  verifyTakosumiHandoffNonce,
} from "../../src/index.ts";

test("parseMobileConnectInput accepts plain host URLs", () => {
  expect(parseMobileConnectInput("host.example/path")).toEqual({
    hostUrl: "https://host.example",
    product: undefined,
    setupTicket: undefined,
  });
});

test("parseMobileConnectInput accepts app handoff URLs", () => {
  expect(
    parseMobileConnectInput(
      "yurucommu://connect?host_url=https%3A%2F%2Fy.example%2Ffeed&product=yurucommu&setup_ticket=s1",
    ),
  ).toEqual({
    hostUrl: "https://y.example",
    product: "yurucommu",
    setupTicket: "s1",
  });
});

test("parseMobileConnectInput accepts JSON QR payloads", () => {
  expect(
    parseMobileConnectInput(
      JSON.stringify({
        host_url: "https://takos.example/workspace",
        product: "takos",
      }),
    ),
  ).toEqual({
    hostUrl: "https://takos.example",
    product: "takos",
    setupTicket: undefined,
  });
});

test("parseMobileConnectInput accepts Host Center return payloads without a Takosumi app scheme", () => {
  expect(
    parseMobileConnectInput(
      "notesapp://connect?host_url=https%3A%2F%2Fnotes.example&product=notes-app",
    ),
  ).toEqual({
    hostUrl: "https://notes.example",
    product: "notes-app",
    setupTicket: undefined,
  });
});

test("parseMobileConnectInput extracts validated handoff_nonce and ignores malformed ones", () => {
  const nonce = "nonce_0123456789ABCDEF";
  expect(
    parseMobileConnectInput(
      `yurucommu://connect?host_url=https%3A%2F%2Fy.example&product=yurucommu&handoff_nonce=${nonce}`,
    ),
  ).toEqual({
    hostUrl: "https://y.example",
    product: "yurucommu",
    setupTicket: undefined,
    handoffNonce: nonce,
  });
  expect(
    parseMobileConnectInput(
      "yurucommu://connect?host_url=https%3A%2F%2Fy.example&product=yurucommu&handoff_nonce=bad!",
    ),
  ).toEqual({
    hostUrl: "https://y.example",
    product: "yurucommu",
    setupTicket: undefined,
  });
  // Duplicated or mixed handoff_nonce parameters are dropped to undefined.
  for (const duplicated of [
    `yurucommu://connect?host_url=https%3A%2F%2Fy.example&product=yurucommu&handoff_nonce=${nonce}&handoff_nonce=nonce_FEDCBA9876543210`,
    `yurucommu://connect?host_url=https%3A%2F%2Fy.example&product=yurucommu&handoff_nonce=${nonce}&handoffNonce=${nonce}`,
    JSON.stringify({
      host_url: "https://y.example",
      product: "yurucommu",
      handoff_nonce: nonce,
      handoffNonce: nonce,
    }),
  ]) {
    expect(parseMobileConnectInput(duplicated), duplicated).toEqual({
      hostUrl: "https://y.example",
      product: "yurucommu",
      setupTicket: undefined,
    });
  }
});

test("parseMobileRouteInput accepts mobile open URLs", () => {
  expect(
    parseMobileRouteInput(
      "takos://open?path=%2Fchat&host_url=https%3A%2F%2Fhost.example%2Fworkspace&product=takos",
      { mobileScheme: "takos", product: "takos" },
    ),
  ).toEqual({
    path: "/chat",
    hostUrl: "https://host.example",
    product: "takos",
  });
});

test("parseMobileRouteInput infers host from absolute route URLs", () => {
  expect(
    parseMobileRouteInput(
      "yurucommu://open?url=https%3A%2F%2Fy.example%2Fnotifications%3Funread%3D1",
      { mobileScheme: "yurucommu", product: "yurucommu" },
    ),
  ).toEqual({
    path: "/notifications?unread=1",
    hostUrl: "https://y.example",
    product: undefined,
  });
});

test("parseMobileRouteInput accepts direct hosted route URLs", () => {
  expect(
    parseMobileRouteInput("https://host.example/chat?thread=1#latest", {
      mobileScheme: "takos",
      product: "takos",
    }),
  ).toEqual({
    path: "/chat?thread=1#latest",
    hostUrl: "https://host.example",
    product: undefined,
  });
});

test("parseMobileRouteInput accepts generic product mobile open URLs", () => {
  expect(
    parseMobileRouteInput(
      "notesapp://open?path=%2Fruns&host_url=https%3A%2F%2Fnotes.example&product=notes-app",
      { mobileScheme: "notesapp", product: "notes-app" },
    ),
  ).toEqual({
    path: "/runs",
    hostUrl: "https://notes.example",
    product: "notes-app",
  });
});

test("parseMobileRouteInput ignores connect URLs and rejects mismatched products", () => {
  expect(
    parseMobileRouteInput(
      "takos://connect?host_url=https%3A%2F%2Fhost.example",
      {
        mobileScheme: "takos",
        product: "takos",
      },
    ),
  ).toBeUndefined();
  expect(() =>
    parseMobileRouteInput("takos://open?path=%2Fchat&product=yurucommu", {
      mobileScheme: "takos",
      product: "takos",
    }),
  ).toThrow("Mobile route payload product mismatch.");
});

test("parseMobileRouteInput refuses paths that leave the host or carry credentials", () => {
  const adapter = { mobileScheme: "yurucommu", product: "yurucommu" };
  const refused: Array<[string, string]> = [
    // Backslash spellings resolve to another origin under the URL parser.
    ["yurucommu://open?path=%2F%5Cevil.example%2Fx&host_url=https%3A%2F%2Fy.example", "same-origin"],
    ["yurucommu://open?path=%2F%5C%5Cevil.example", "same-origin"],
    ["yurucommu://open?path=%2F%2Fevil.example", "same-origin"],
    ["yurucommu://open?path=javascript%3Aalert(1)", "http or https"],
    ["yurucommu://open?path=data%3Atext%2Fhtml%2Cx", "http or https"],
    // Whitespace and control characters.
    ["yurucommu://open?path=%2Ffeed%0Ax", "control characters"],
    ["yurucommu://open?path=%2Ffe%09ed", "control characters"],
    ["yurucommu://open?path=%2Ffeed%20x", "control characters"],
    // Credentials in the query or the fragment.
    ["yurucommu://open?path=%2Foauth%2Fcallback%3Fcode%3Dattacker%26state%3Ds", "credentials"],
    ["yurucommu://open?path=%2F%3Faccess_token%3Dt", "credentials"],
    ["yurucommu://open?path=%2F%3FAccess-Token%3Dt", "credentials"],
    ["yurucommu://open?path=%2Fsettings%23id_token%3Dt", "credentials"],
    ["https://y.example/login?session=s", "credentials"],
    ["https://y.example/#refresh_token=r", "credentials"],
  ];
  for (const [input, reason] of refused) {
    expect(() => parseMobileRouteInput(input, adapter), input).toThrow(reason);
  }
  expect(() =>
    parseMobileRouteInput(`yurucommu://open?path=/${"a".repeat(2048)}`, adapter),
  ).toThrow("too long");
});

test("parseMobileRouteInput keeps ordinary same-origin paths", () => {
  const adapter = { mobileScheme: "yurucommu", product: "yurucommu" };
  expect(
    parseMobileRouteInput(
      "yurucommu://open?path=%2Fusers%2Falice%3Ftab%3Dposts%23top&host_url=https%3A%2F%2Fy.example",
      adapter,
    ),
  ).toEqual({
    path: "/users/alice?tab=posts#top",
    hostUrl: "https://y.example",
    product: undefined,
  });
  // A Takosumi screen URL (`{url}`) is a full same-origin URL.
  expect(
    parseMobileRouteInput(
      "yurucommu://open?url=https%3A%2F%2Fy.example%2F",
      adapter,
    ),
  ).toEqual({ path: "/", hostUrl: "https://y.example", product: undefined });
  // Encoded slashes stay inside the path.
  expect(
    parseMobileRouteInput("yurucommu://open?path=%2F%252F%252Fevil", adapter)?.path,
  ).toBe("/%2F%2Fevil");
});

test("parseMobileRouteInput only reads web URLs as route URLs", () => {
  const adapter = { mobileScheme: "yurucommu", product: "yurucommu" };
  for (const value of [
    "ftp://y.example/x",
    "yurucommu://open?path=/",
    "file:///etc/passwd",
    "blob:https://y.example/1",
    "about:blank",
  ]) {
    expect(
      () => parseMobileRouteInput(`yurucommu://open?url=${encodeURIComponent(value)}`, adapter),
      value,
    ).toThrow("http or https");
  }
});

test("parseMobileRouteInput screens credential names like Takosumi does, and more", () => {
  const adapter = { mobileScheme: "yurucommu", product: "yurucommu" };
  const refused = [
    "/?auth_token=t",
    "/?oauth_token=t",
    "/?oauth_verifier=v",
    "/?setup_ticket=s",
    "/?ticket=ST-1",
    "/?X-Amz-Signature=s",
    "/?X-Amz-Date=20260101T000000Z",
    "/?x-goog-credential=c",
    "/?signing_key=k",
    "/?client_assertion=a",
    "/?SAMLResponse=r",
    "/?csrfToken=t",
    "/?a=1;code=x",
    "/?a=1;Session_Id=x",
    "/files;jsessionid=abc/list",
    "/x;PHPSESSID=abc",
    "/#/callback?code=x",
    "/#!/cb?access_token=t",
    "/#state=s&id_token=t",
    "/?%2561ccess_token=t",
    "/?access%5Ftoken=t",
    "/join?code=abc",
  ];
  for (const path of refused) {
    expect(
      () => parseMobileRouteInput(`yurucommu://open?path=${encodeURIComponent(path)}`, adapter),
      path,
    ).toThrow("must not carry credentials");
  }
  const kept = [
    "/docs#code",
    "/docs#session",
    "/settings#token-help",
    "/?pageToken=abc&nextPageToken=def",
    "/?continuationToken=c",
    "/?token=",
    "/?code",
    "/search?q=password+reset",
    "/users/session-notes",
  ];
  for (const path of kept) {
    expect(
      parseMobileRouteInput(`yurucommu://open?path=${encodeURIComponent(path)}`, adapter)?.path,
      path,
    ).toBe(path);
  }
});

test("a product can accept invite codes in routes, never on OAuth paths", () => {
  const adapter = {
    mobileScheme: "yurucommu",
    product: "yurucommu",
    allowRouteCodeParameter: true,
  };
  expect(
    parseMobileRouteInput("yurucommu://open?path=%2Fjoin%3Fcode%3Dabc", adapter)?.path,
  ).toBe("/join?code=abc");
  expect(
    parseMobileRouteInput("yurucommu://open?path=%2F%23%2Fjoin%3Fcode%3Dabc", adapter)?.path,
  ).toBe("/#/join?code=abc");
  for (const path of [
    "/oauth/callback?code=x",
    "/auth/callback?code=x",
    "/oauth2/authorize?code=x",
    "/join?code=abc&token=t",
  ]) {
    expect(
      () => parseMobileRouteInput(`yurucommu://open?path=${encodeURIComponent(path)}`, adapter),
      path,
    ).toThrow("must not carry credentials");
  }
});

test("parseMobileRouteInput folds or refuses non-ASCII parameter names", () => {
  const adapter = { mobileScheme: "yurucommu", product: "yurucommu" };
  const open = (path: string) =>
    parseMobileRouteInput(`yurucommu://open?path=${encodeURIComponent(path)}`, adapter);
  // Full-width letters fold to ASCII (NFKC) and are then matched.
  expect(() => open("/?\uff54\uff4f\uff4b\uff45\uff4e=t")).toThrow("must not carry credentials");
  expect(() => open("/#\uff43\uff4f\uff44\uff45=c")).toThrow("must not carry credentials");
  // Other scripts could spell a credential in lookalike letters.
  for (const path of [
    "/?t\u043eken=t", // Cyrillic o
    "/?\u0430ccess_token=t", // Cyrillic a
    "/?\u540d\u524d=x",
    "/x;s\u0435ssionid=s", // Cyrillic e in a path parameter
  ]) {
    expect(() => open(path), path).toThrow("must be ASCII");
  }
  // Non-ASCII values and names without a value are fine.
  expect(open("/search?q=\u691c\u7d22")?.path).toBe("/search?q=\u691c\u7d22");
  expect(open("/docs#\u5c0e\u5165")?.path).toBe("/docs#\u5c0e\u5165");
});

test("parseMobileRouteInput reads names inside trailing brackets", () => {
  const adapter = { mobileScheme: "yurucommu", product: "yurucommu" };
  const open = (path: string) =>
    parseMobileRouteInput(`yurucommu://open?path=${encodeURIComponent(path)}`, adapter);
  for (const path of [
    "/?token[]=t",
    "/?access_token[0]=t",
    "/?auth[token]=t",
    "/?user[password]=p",
    "/?session[][id]=s",
    "/#/cb?code[]=c",
  ]) {
    expect(() => open(path), path).toThrow("must not carry credentials");
  }
  expect(open("/?filter[status]=open&ids[]=1")?.path).toBe(
    "/?filter[status]=open&ids[]=1",
  );
});

test("an invite-code product still refuses code under an OAuth fragment route", () => {
  const adapter = {
    mobileScheme: "yurucommu",
    product: "yurucommu",
    allowRouteCodeParameter: true,
  };
  for (const path of [
    "/join#/oauth/callback?code=x",
    "/#/auth/callback?code=x",
    "/join?code=x#/oauth/cb",
  ]) {
    expect(
      () => parseMobileRouteInput(`yurucommu://open?path=${encodeURIComponent(path)}`, adapter),
      path,
    ).toThrow("must not carry credentials");
  }
  expect(
    parseMobileRouteInput("yurucommu://open?path=%2Fjoin%3Fcode%3Dx%23%2Fwelcome", adapter)?.path,
  ).toBe("/join?code=x#/welcome");
});

test("parseMobileConnectInput fails closed on parameter pollution, unsafe schemes, malformed products, and wrong schemes", () => {
  for (const polluted of [
    "yurucommu://connect?host_url=https%3A%2F%2Fevil.example&host_url=https%3A%2F%2Fgood.example",
    "yurucommu://connect?host_url=https%3A%2F%2Fevil.example&hostUrl=https%3A%2F%2Fgood.example",
    "yurucommu://connect?host_url=https%3A%2F%2Fa.example&product=yurucommu&product=takos",
    "yurucommu://connect?host_url=https%3A%2F%2Fa.example&setup_ticket=t1&setupTicket=t2",
    JSON.stringify({
      host_url: "https://evil.example",
      hostUrl: "https://good.example",
    }),
    JSON.stringify({
      host_url: "https://a.example",
      setup_ticket: "t1",
      setupTicket: "t2",
    }),
  ]) {
    expect(() => parseMobileConnectInput(polluted), polluted).toThrow("duplicate");
  }

  for (const malformedProduct of [
    "yurucommu://connect?host_url=https%3A%2F%2Fa.example&product=BAD!PRODUCT",
    JSON.stringify({ host_url: "https://a.example", product: "../evil" }),
  ]) {
    expect(() => parseMobileConnectInput(malformedProduct), malformedProduct).toThrow(
      "product is invalid",
    );
  }

  for (const unsafeScheme of [
    "javascript://x/?host_url=https%3A%2F%2Fa.example",
    "javascript:1234?host_url=https%3A%2F%2Fa.example",
    "intent://connect?host_url=https%3A%2F%2Fa.example",
    "file://localhost/?host_url=https%3A%2F%2Fa.example",
  ]) {
    expect(() => parseMobileConnectInput(unsafeScheme), unsafeScheme).toThrow(
      "scheme is not allowed",
    );
  }

  expect(() =>
    parseMobileConnectInput(
      "yurucommu://connect?host_url=https%3A%2F%2Fa.example#frag",
    ),
  ).toThrow("fragment");
  expect(() =>
    parseMobileConnectInput(
      "yurucommu://user:pass@connect?host_url=https%3A%2F%2Fa.example",
    ),
  ).toThrow("credentials");
  expect(() =>
    parseMobileConnectInputWithOptions(
      "takos://connect?host_url=https%3A%2F%2Fa.example",
      { expectedScheme: "yurucommu" },
    ),
  ).toThrow("scheme does not match");
  expect(() =>
    parseMobileConnectInputWithOptions(
      "yurucommu://evil?host_url=https%3A%2F%2Fa.example",
      { expectedScheme: "yurucommu" },
    ),
  ).toThrow("Unsupported mobile connect link");
  expect(() =>
    parseMobileConnectInputWithOptions("yurucommu://unknown", {
      expectedScheme: "yurucommu",
    }),
  ).toThrow("Unsupported mobile connect link");
});

test("parseMobileConnectInput stays unary for Array.map, accepts pretty-printed JSON, and throws non-retryable Error on invalid URLs", () => {
  expect(["host.example", "https://a.example/path"].map(parseMobileConnectInput)).toEqual([
    { hostUrl: "https://host.example", product: undefined, setupTicket: undefined },
    { hostUrl: "https://a.example", product: undefined, setupTicket: undefined },
  ]);

  expect(
    parseMobileConnectInput(
      JSON.stringify(
        {
          host_url: "https://takos.example/workspace",
          product: "takos",
          setup_ticket: "ticket-1",
        },
        null,
        2,
      ),
    ),
  ).toEqual({
    hostUrl: "https://takos.example",
    product: "takos",
    setupTicket: "ticket-1",
  });

  expect(
    parseMobileRouteInput(
      JSON.stringify(
        {
          host_url: "https://takos.example/workspace",
          product: "takos",
          path: "/chat",
        },
        null,
        2,
      ),
      { mobileScheme: "takos", product: "takos" },
    ),
  ).toEqual({
    hostUrl: "https://takos.example",
    product: "takos",
    path: "/chat",
  });

  expect(() =>
    parseMobileConnectInput(
      JSON.stringify({ host_url: "https://takos.example\n", product: "takos" }),
    ),
  ).toThrow("control characters");
  expect(() =>
    parseMobileRouteInput(
      JSON.stringify({ host_url: "https://takos.example", path: "/chat\n" }),
      { mobileScheme: "takos", product: "takos" },
    ),
  ).toThrow("control characters");

  let caught: unknown;
  try {
    parseMobileConnectInput("not a valid url");
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect(caught instanceof TypeError).toBe(false);
  expect(classifyMobileError(caught)).toEqual({
    kind: "invalid-input",
    retryable: false,
    reauthRequired: false,
  });
});

test("parseTakosumiConnectCallback verifies scheme, origin allowlist, product, HTTPS host, and one-time nonce", () => {
  const adapter = {
    mobileScheme: "yurume",
    product: "yurume",
    acceptedConnectProducts: ["yurume", "yurucommu", "yurumeet"],
  };
  const nonce = "nonce_0123456789ABCDEF";
  const now = 1_700_000_000_000;

  const verified = parseTakosumiConnectCallback({
    callbackUrl: `yurume://connect?host_url=${encodeURIComponent("https://meet.example/talk")}&product=yurumeet&run_id=run_42&capsule_id=cap_7&setup_ticket=tk_1&handoff_nonce=${nonce}`,
    adapter,
    expectedNonce: nonce,
    nonceExpiresAt: now + 60_000,
    now,
    requireVerifiedNonce: true,
  });
  expect(verified).toEqual({
    payload: {
      hostUrl: "https://meet.example",
      product: "yurumeet",
      setupTicket: "tk_1",
      handoffNonce: nonce,
    },
    runId: "run_42",
    capsuleId: "cap_7",
    nonceStatus: "verified",
    roundtripVerified: true,
  });

  // Explicit HTTPS Universal Link origin allowlist works only for that origin and `/connect`.
  const universal = parseTakosumiConnectCallback({
    callbackUrl: `https://open.yurumeet.example/connect?host_url=${encodeURIComponent("https://meet.example")}&product=yurumeet&handoff_nonce=${nonce}`,
    adapter,
    allowedCallbackOrigins: ["https://open.yurumeet.example"],
    expectedNonce: nonce,
    nonceExpiresAt: now + 60_000,
    now,
  });
  expect(universal.roundtripVerified).toBe(true);
  expect(universal.payload.hostUrl).toBe("https://meet.example");

  // Unsolicited connect link without nonce stays distinguished from verified roundtrip.
  const unsolicited = parseTakosumiConnectCallback({
    callbackUrl: `yurume://connect?host_url=${encodeURIComponent("https://meet.example")}`,
    adapter,
    expectedNonce: nonce,
    nonceExpiresAt: now + 60_000,
    now,
  });
  expect(unsolicited.nonceStatus).toBe("missing");
  expect(unsolicited.roundtripVerified).toBe(false);

  // Expired and mismatched nonces fail when requireVerifiedNonce is enabled.
  expect(
    verifyTakosumiHandoffNonce({
      receivedNonce: nonce,
      expectedNonce: nonce,
      expiresAt: now - 1,
      now,
    }),
  ).toBe("expired");
  expect(() =>
    parseTakosumiConnectCallback({
      callbackUrl: `yurume://connect?host_url=${encodeURIComponent("https://meet.example")}&handoff_nonce=${nonce}`,
      adapter,
      expectedNonce: nonce,
      nonceExpiresAt: now - 1,
      now,
      requireVerifiedNonce: true,
    }),
  ).toThrow("handoff_nonce expired");
  expect(() =>
    parseTakosumiConnectCallback({
      callbackUrl: `yurume://connect?host_url=${encodeURIComponent("https://meet.example")}&handoff_nonce=other_0123456789ABCDEF`,
      adapter,
      expectedNonce: nonce,
      nonceExpiresAt: now + 60_000,
      now,
      requireVerifiedNonce: true,
    }),
  ).toThrow("handoff_nonce mismatch");

  // Loopback HTTP host_url is refused by default, allowed only when explicitly opted in.
  expect(() =>
    parseTakosumiConnectCallback({
      callbackUrl: `yurume://connect?host_url=${encodeURIComponent("http://127.0.0.1:8787")}`,
      adapter,
    }),
  ).toThrow("host_url must use https");
  expect(
    parseTakosumiConnectCallback({
      callbackUrl: `yurume://connect?host_url=${encodeURIComponent("http://127.0.0.1:8787")}`,
      adapter,
      allowLoopbackHost: true,
    }).payload.hostUrl,
  ).toBe("http://127.0.0.1:8787");

  // Spoofed schemes, unallowlisted origins, duplicate params, and cross-product links are rejected.
  for (const rejected of [
    `takos://connect?host_url=${encodeURIComponent("https://meet.example")}`,
    `yurume://open?host_url=${encodeURIComponent("https://meet.example")}`,
    `https://attacker.example/connect?host_url=${encodeURIComponent("https://meet.example")}`,
    `https://open.yurumeet.example/other?host_url=${encodeURIComponent("https://meet.example")}`,
    `http://open.yurumeet.example/connect?host_url=${encodeURIComponent("https://meet.example")}`,
    `yurume://connect?host_url=${encodeURIComponent("https://meet.example")}&product=takos`,
    `yurume://connect?host_url=${encodeURIComponent("https://meet.example")}&host_url=${encodeURIComponent("https://evil.example")}`,
    `yurume://connect?host_url=${encodeURIComponent("https://meet.example")}&handoff_nonce=short`,
    `yurume://connect?host_url=${encodeURIComponent("https://meet.example")}#fragment`,
    "yurume://connect?product=yurumeet",
  ]) {
    expect(
      () =>
        parseTakosumiConnectCallback({
          callbackUrl: rejected,
          adapter,
          allowedCallbackOrigins: ["https://open.yurumeet.example"],
        }),
      rejected,
    ).toThrow();
  }
});

test("parseMobileRouteInput rejects duplicate parameters and malformed product keys", () => {
  const adapter = { mobileScheme: "yurucommu", product: "yurucommu" };
  for (const bad of [
    "yurucommu://open?path=%2F&url=https%3A%2F%2Fy.example%2F",
    "yurucommu://open?path=%2F&host_url=https%3A%2F%2Fa.example&hostUrl=https%3A%2F%2Fb.example",
    "yurucommu://open?path=%2F&product=yurucommu&product=takos",
    "yurucommu://open?path=%2F&product=BAD!",
  ]) {
    expect(() => parseMobileRouteInput(bad, adapter), bad).toThrow();
  }
});
