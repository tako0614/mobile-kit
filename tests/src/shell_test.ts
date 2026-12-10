import { expect, test } from "bun:test";
import {
  copyMobileText,
  createDirectDeployHref,
  createFirstRunActions,
  createHostCenterHref,
  createMobileReturnUri,
  type MobileProductAdapter,
} from "../../src/index.ts";
import { defineMobileHostActions } from "../../src/host-actions.ts";
import { resolvePushNotificationPath } from "../../src/push-navigation.ts";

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
  directDeployLabel: "Cloudflare",
  directDeployUrl: "https://deploy.example/?source=takos",
  urlPlaceholder: "https://workspace.example.com",
  primaryActionLabel: "Connect",
  accentColor: "#166534",
  mobileScheme: "takos",
};

test("createMobileReturnUri builds product-specific deep link returns", () => {
  expect(createMobileReturnUri(adapter)).toBe("takos://connect");
  expect(createMobileReturnUri(adapter, "/oauth/callback")).toBe(
    "takos://oauth/callback",
  );
});

test("createFirstRunActions exposes URL, payload, and host actions", () => {
  expect(createFirstRunActions(adapter).map((action) => action.id)).toEqual([
    "url",
    "qr",
    "direct-deploy",
    "host",
  ]);
});

test("createFirstRunActions can hide Host Center action for Host Center-only adapters", () => {
  expect(
    createFirstRunActions({
      ...adapter,
      product: "notes-app",
      appName: "Notes",
      hostNoun: "Notes host",
      hostCenterLabel: undefined,
      mobileScheme: "notesapp",
    }).map((action) => action.id),
  ).toEqual(["url", "qr", "direct-deploy"]);
});

test("createDirectDeployHref requires an explicitly secure product URL", () => {
  expect(createDirectDeployHref(adapter)).toBe(
    "https://deploy.example/?source=takos",
  );
  expect(() =>
    createDirectDeployHref({
      ...adapter,
      directDeployUrl: "http://deploy.example/takos",
    }),
  ).toThrow("Direct deployment URL must use https");
});

test("defineMobileHostActions validates static same-origin host paths", () => {
  const actions = defineMobileHostActions([
    { label: "Home", description: "Open home.", path: "/" },
    { label: "Settings", description: "Open settings.", path: "/settings" },
  ]);

  expect(actions.map((action) => action.path)).toEqual(["/", "/settings"]);
  expect(() =>
    defineMobileHostActions([
      {
        label: "Bad",
        description: "Open remote.",
        path: "https://evil.example",
      },
    ]),
  ).toThrow("Host action path must be same-origin: Bad");
  expect(() =>
    defineMobileHostActions([
      { label: "Blank", description: " ", path: "/blank" },
    ]),
  ).toThrow("Host action description is required: Blank");
});

test("copyMobileText writes through the native clipboard seam", async () => {
  const writes: unknown[] = [];
  await copyMobileText({
    text: "https://host.example",
    label: "Host URL",
    async writeClipboardText(input) {
      writes.push(input);
    },
  });

  expect(writes).toEqual([
    {
      text: "https://host.example",
      label: "Host URL",
    },
  ]);
});

test("copyMobileText reports unavailable clipboard support", async () => {
  await expect(
    copyMobileText({
      text: "https://host.example",
      unavailableMessage: "Copy is unavailable.",
    }),
  ).rejects.toThrow("Copy is unavailable.");
});

test("provider event ids open the notification inbox when no route is present", () => {
  const session = {
    hostUrl: "https://host.example",
    product: "takos" as const,
    oidcIssuer: "https://host.example",
    accessToken: "access-token",
    tokenType: "Bearer",
    createdAt: "2026-07-14T00:00:00.000Z",
  };

  expect(
    resolvePushNotificationPath({
      session,
      kind: "tapped",
      notification: { data: { event_id: "notification-1" } },
    }),
  ).toBe("/notifications");
  expect(
    resolvePushNotificationPath({
      session,
      kind: "tapped",
      notification: {
        data: { event_id: "notification-1", path: "/runs/run-1" },
      },
    }),
  ).toBe("/runs/run-1");
});

test("createHostCenterHref passes source.path, handoff_nonce, and custom Takosumi origin override", () => {
  const nonce = "nonce_0123456789ABCDEF";
  const custom = createHostCenterHref({
    adapter,
    returnUri: "takos://connect",
    handoffNonce: nonce,
    hostCenterOriginOverride: "selfhost.takosumi.example",
  });
  const parsed = new URL(custom);
  expect(parsed.origin).toBe("https://selfhost.takosumi.example");
  expect(parsed.pathname).toBe("/install");
  expect(parsed.searchParams.get("git")).toBe("https://github.com/acme/takos.git");
  expect(parsed.searchParams.get("path")).toBe("deploy/opentofu");
  expect(parsed.searchParams.get("product")).toBe("takos");
  expect(parsed.searchParams.get("return_uri")).toBe("takos://connect");
  expect(parsed.searchParams.get("handoff_nonce")).toBe(nonce);
});
