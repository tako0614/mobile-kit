import type {
  MobileConnectPayload,
  MobileProductAdapter,
  MobileProductKind,
  MobileRoutePayload,
} from "./types.ts";
import { isMobileProductKind } from "./contract/mobile.ts";
import { parseTakosumiAppHandoffNonce } from "./contract/app-handoff.ts";
import { requireMobileProductKey } from "./product-key.ts";
import {
  constantTimeStringEqual,
  isLoopbackHostUrl,
  normalizeHostUrl,
} from "./url.ts";
import { assertSafeMobileRoutePath } from "./route-safety.ts";

export const MAX_MOBILE_CONNECT_INPUT_LENGTH = 4096;

const DISALLOWED_CONNECT_SCHEMES = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "blob:",
  "file:",
  "about:",
  "filesystem:",
  "view-source:",
  "intent:",
  "content:",
  "mailto:",
  "tel:",
  "sms:",
]);

export interface ParseMobileConnectInputOptions {
  /**
   * When set (for example from OS deep-link handling), custom-scheme connect
   * URLs must match `<expectedScheme>://connect`.
   */
  readonly expectedScheme?: string;
}

export type TakosumiHandoffNonceStatus =
  | "verified"
  | "missing"
  | "mismatch"
  | "expired";

export interface VerifyTakosumiHandoffNonceInput {
  readonly receivedNonce?: string;
  readonly expectedNonce?: string;
  readonly expiresAt?: number;
  readonly now?: number;
}

export interface ParseTakosumiConnectCallbackInput {
  readonly callbackUrl: string;
  readonly adapter: Pick<
    MobileProductAdapter,
    | "mobileScheme"
    | "product"
    | "acceptAnyConnectProduct"
    | "acceptedConnectProducts"
  >;
  /**
   * Optional explicit HTTPS origins allowed to deliver `/connect` Universal Link
   * or App Link callbacks in addition to `<mobileScheme>://connect`.
   */
  readonly allowedCallbackOrigins?: readonly string[];
  readonly expectedNonce?: string;
  readonly nonceExpiresAt?: number;
  readonly now?: number;
  /** When true, rejects callbacks whose handoff_nonce is not verified. */
  readonly requireVerifiedNonce?: boolean;
  /**
   * Allow loopback `http://` targets in `host_url` for local development.
   * Defaults to false so production Takosumi callbacks enforce HTTPS strictly.
   */
  readonly allowLoopbackHost?: boolean;
}

export interface VerifiedTakosumiConnectCallback {
  readonly payload: MobileConnectPayload;
  readonly runId?: string;
  readonly capsuleId?: string;
  readonly nonceStatus: TakosumiHandoffNonceStatus;
  readonly roundtripVerified: boolean;
}

export function parseMobileProductKind(
  value: unknown,
): MobileProductKind | undefined {
  return isMobileProductKind(value) ? value : undefined;
}

export function verifyTakosumiHandoffNonce(
  input: VerifyTakosumiHandoffNonceInput,
): TakosumiHandoffNonceStatus {
  if (input.receivedNonce === undefined || input.receivedNonce === "") {
    return "missing";
  }
  const received = parseTakosumiAppHandoffNonce(input.receivedNonce);
  if (!received) return "mismatch";
  const expected = parseTakosumiAppHandoffNonce(input.expectedNonce);
  if (!expected) return "mismatch";
  if (input.expiresAt !== undefined) {
    const now = input.now ?? Date.now();
    if (!Number.isFinite(input.expiresAt) || now > input.expiresAt) {
      return "expired";
    }
  }
  return constantTimeStringEqual(received, expected) ? "verified" : "mismatch";
}

export function parseMobileConnectInput(input: string): MobileConnectPayload {
  return parseMobileConnectInputWithOptions(input, {});
}

export function parseMobileConnectInputWithOptions(
  input: string,
  options: ParseMobileConnectInputOptions = {},
): MobileConnectPayload {
  const raw = input.trim();
  if (!raw) throw new Error("Connect payload is required.");
  if (raw.length > MAX_MOBILE_CONNECT_INPUT_LENGTH) {
    throw new Error("Connect payload is too long.");
  }

  if (raw.startsWith("{")) {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed)) {
      throw new Error("Connect JSON payload must be an object.");
    }
    if (hasOwn(parsed, "host_url") && hasOwn(parsed, "hostUrl")) {
      throw new Error("Connect payload contains duplicate host_url fields.");
    }
    if (hasOwn(parsed, "setup_ticket") && hasOwn(parsed, "setupTicket")) {
      throw new Error("Connect payload contains duplicate setup_ticket fields.");
    }
    const rawHostUrl = parsed.host_url ?? parsed.hostUrl;
    if (typeof rawHostUrl !== "string") {
      throw new Error("Host URL is required.");
    }
    if (hasControlChars(rawHostUrl)) {
      throw new Error("Connect payload must not contain control characters.");
    }
    const rawProduct = parsed.product;
    let product: MobileProductKind | undefined;
    if (rawProduct !== undefined && rawProduct !== null) {
      if (typeof rawProduct !== "string" || hasControlChars(rawProduct)) {
        throw new Error("Mobile connect payload product is invalid.");
      }
      product = parseMobileProductKind(rawProduct);
      if (!product) {
        throw new Error("Mobile connect payload product is invalid.");
      }
    }
    const rawSetupTicket = parsed.setup_ticket ?? parsed.setupTicket;
    let setupTicket: string | undefined;
    if (typeof rawSetupTicket === "string") {
      if (hasControlChars(rawSetupTicket)) {
        throw new Error("Connect payload must not contain control characters.");
      }
      setupTicket = rawSetupTicket;
    }
    const hasDuplicateJsonNonce =
      hasOwn(parsed, "handoff_nonce") && hasOwn(parsed, "handoffNonce");
    return normalizePayload({
      hostUrl: rawHostUrl,
      product,
      setupTicket,
      handoffNonce: hasDuplicateJsonNonce
        ? undefined
        : parseTakosumiAppHandoffNonce(
            parsed.handoff_nonce ?? parsed.handoffNonce,
          ),
    });
  }

  if (hasControlChars(input)) {
    throw new Error("Connect payload must not contain control characters.");
  }

  const rawScheme = /^([a-z][a-z0-9+.-]*):/iu.exec(raw)?.[1]?.toLowerCase();
  if (rawScheme && DISALLOWED_CONNECT_SCHEMES.has(`${rawScheme}:`)) {
    throw new Error("Connect link scheme is not allowed.");
  }

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    ? raw
    : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error("Connect payload must be a valid URL.");
  }
  const hostUrlParams = [
    ...url.searchParams.getAll("host_url"),
    ...url.searchParams.getAll("hostUrl"),
  ];

  if (hostUrlParams.length > 0) {
    if (DISALLOWED_CONNECT_SCHEMES.has(url.protocol)) {
      throw new Error("Connect link scheme is not allowed.");
    }
    if (url.username || url.password) {
      throw new Error("Connect link must not include credentials.");
    }
    if (url.hash) {
      throw new Error("Connect link must not include a fragment.");
    }
    if (
      options.expectedScheme &&
      url.protocol !== "https:" &&
      url.protocol !== "http:"
    ) {
      assertExpectedCustomConnectTarget(url, options.expectedScheme);
    }
    if (hostUrlParams.length > 1) {
      throw new Error("Connect payload contains duplicate host_url parameters.");
    }
    const productParams = url.searchParams.getAll("product");
    if (productParams.length > 1) {
      throw new Error("Connect payload contains duplicate product parameters.");
    }
    let product: MobileProductKind | undefined;
    if (productParams.length === 1) {
      product = parseMobileProductKind(productParams[0]);
      if (!product) {
        throw new Error("Mobile connect payload product is invalid.");
      }
    }
    const setupTicketParams = [
      ...url.searchParams.getAll("setup_ticket"),
      ...url.searchParams.getAll("setupTicket"),
    ];
    if (setupTicketParams.length > 1) {
      throw new Error(
        "Connect payload contains duplicate setup_ticket parameters.",
      );
    }
    const handoffNonceParams = [
      ...url.searchParams.getAll("handoff_nonce"),
      ...url.searchParams.getAll("handoffNonce"),
    ];
    return normalizePayload({
      hostUrl: hostUrlParams[0] ?? "",
      product,
      setupTicket: setupTicketParams[0] || undefined,
      handoffNonce:
        handoffNonceParams.length === 1
          ? parseTakosumiAppHandoffNonce(handoffNonceParams[0])
          : undefined,
    });
  }

  if (
    options.expectedScheme &&
    url.protocol !== "https:" &&
    url.protocol !== "http:"
  ) {
    throw new Error("Unsupported mobile connect link.");
  }

  return normalizePayload({ hostUrl: raw });
}

/**
 * Strictly parses and validates an incoming Takosumi connect callback deep link
 * (`<mobileScheme>://connect?host_url=...` or an explicitly allowlisted HTTPS
 * Universal Link / App Link) with scheme/origin, product, parameter-uniqueness,
 * HTTPS host, and constant-time `handoff_nonce` verification.
 */
export function parseTakosumiConnectCallback(
  input: ParseTakosumiConnectCallbackInput,
): VerifiedTakosumiConnectCallback {
  if (hasControlChars(input.callbackUrl)) {
    throw new Error("Takosumi callback URL must not contain control characters.");
  }
  const raw = input.callbackUrl.trim();
  if (!raw) throw new Error("Takosumi callback URL is required.");
  if (raw.length > MAX_MOBILE_CONNECT_INPUT_LENGTH) {
    throw new Error("Takosumi callback URL is too long.");
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Takosumi callback URL must be a valid URL.");
  }
  if (url.username || url.password) {
    throw new Error("Takosumi callback URL must not include credentials.");
  }
  if (url.hash) {
    throw new Error("Takosumi callback URL must not include a fragment.");
  }

  const expectedScheme = input.adapter.mobileScheme.toLowerCase();
  if (url.protocol === `${expectedScheme}:`) {
    assertExpectedCustomConnectTarget(url, expectedScheme);
  } else if (url.protocol === "https:") {
    const allowedOrigins = normalizeAllowedCallbackOrigins(
      input.allowedCallbackOrigins,
    );
    if (
      !allowedOrigins.has(url.origin) ||
      (url.pathname !== "/connect" && url.pathname !== "/connect/")
    ) {
      throw new Error("Takosumi callback URL origin or path is not allowed.");
    }
  } else {
    throw new Error("Takosumi callback URL scheme is not allowed.");
  }

  const hostUrlParams = [
    ...url.searchParams.getAll("host_url"),
    ...url.searchParams.getAll("hostUrl"),
  ];
  if (hostUrlParams.length === 0) {
    throw new Error("Takosumi callback URL is missing host_url.");
  }
  if (hostUrlParams.length > 1) {
    throw new Error("Takosumi callback URL contains duplicate host_url parameters.");
  }
  const normalizedHostUrl = normalizeHostUrl(hostUrlParams[0] ?? "");
  if (
    !input.allowLoopbackHost &&
    normalizedHostUrl.startsWith("http://") &&
    isLoopbackHostUrl(normalizedHostUrl)
  ) {
    throw new Error("Takosumi callback host_url must use https.");
  }

  const productParams = url.searchParams.getAll("product");
  if (productParams.length > 1) {
    throw new Error("Takosumi callback URL contains duplicate product parameters.");
  }
  let product: MobileProductKind | undefined;
  if (productParams.length === 1) {
    product = parseMobileProductKind(productParams[0]);
    if (!product) {
      throw new Error("Takosumi callback product is invalid.");
    }
    if (!isAcceptedConnectProduct(input.adapter, product)) {
      throw new Error("Mobile connect payload product mismatch.");
    }
  }

  const setupTicket = readSingleOptionalCallbackToken(
    url.searchParams,
    ["setup_ticket", "setupTicket"],
    "setup_ticket",
    512,
  );
  const runId = readSingleOptionalCallbackToken(
    url.searchParams,
    ["run_id", "runId"],
    "run_id",
    256,
  );
  const capsuleId = readSingleOptionalCallbackToken(
    url.searchParams,
    ["capsule_id", "capsuleId"],
    "capsule_id",
    256,
  );

  const rawNonceParams = [
    ...url.searchParams.getAll("handoff_nonce"),
    ...url.searchParams.getAll("handoffNonce"),
  ];
  if (rawNonceParams.length > 1) {
    throw new Error(
      "Takosumi callback URL contains duplicate handoff_nonce parameters.",
    );
  }
  let handoffNonce: string | undefined;
  if (rawNonceParams.length === 1) {
    handoffNonce = parseTakosumiAppHandoffNonce(rawNonceParams[0]);
    if (!handoffNonce) {
      throw new Error("Takosumi callback handoff_nonce is invalid.");
    }
  }

  const nonceStatus = verifyTakosumiHandoffNonce({
    receivedNonce: handoffNonce,
    expectedNonce: input.expectedNonce,
    expiresAt: input.nonceExpiresAt,
    now: input.now,
  });
  if (input.requireVerifiedNonce && nonceStatus !== "verified") {
    throw new Error(`Takosumi callback handoff_nonce ${nonceStatus}.`);
  }

  return {
    payload: {
      hostUrl: normalizedHostUrl,
      product,
      setupTicket,
      ...(handoffNonce ? { handoffNonce } : {}),
    },
    ...(runId ? { runId } : {}),
    ...(capsuleId ? { capsuleId } : {}),
    nonceStatus,
    roundtripVerified: nonceStatus === "verified",
  };
}

/**
 * True when an incoming deep-link or web launch URL targets a connect callback
 * (`<mobileScheme>://connect` or `https://<host>/connect` carrying `host_url`
 * or matching an explicitly configured callback origin). Used by launch
 * dispatchers so HTTPS `/connect` callbacks are never swallowed as host routes.
 */
export function isTakosumiConnectCallbackUrl(
  input: string,
  options: {
    readonly mobileScheme: string;
    readonly allowedCallbackOrigins?: readonly string[];
  },
): boolean {
  if (hasControlChars(input)) return false;
  const raw = input.trim();
  if (!raw || raw.length > MAX_MOBILE_CONNECT_INPUT_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const expectedScheme = options.mobileScheme.toLowerCase();
  if (url.protocol === `${expectedScheme}:`) {
    return (
      url.hostname === "connect" &&
      (url.pathname === "" || url.pathname === "/")
    );
  }
  if (url.protocol === "https:" || url.protocol === "http:") {
    const isConnectPath =
      url.pathname === "/connect" || url.pathname === "/connect/";
    if (!isConnectPath) return false;
    const allowedOrigins = normalizeAllowedCallbackOrigins(
      options.allowedCallbackOrigins,
    );
    if (url.protocol === "https:" && allowedOrigins.has(url.origin)) {
      return true;
    }
    return url.searchParams.has("host_url") || url.searchParams.has("hostUrl");
  }
  return false;
}

export function parseMobileRouteInput(
  input: string,
  adapter: Pick<MobileProductAdapter, "mobileScheme" | "product"> &
    Partial<Pick<MobileProductAdapter, "allowRouteCodeParameter">>,
): MobileRoutePayload | undefined {
  const expectedProduct = requireMobileProductKey(
    adapter.product,
    "Expected product",
  );
  const raw = input.trim();
  if (!raw) return undefined;

  if (raw.startsWith("{")) {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed) || !isRouteLikeJson(parsed)) return undefined;
    let product: MobileProductKind | undefined;
    if (parsed.product !== undefined && parsed.product !== null) {
      if (typeof parsed.product !== "string" || hasControlChars(parsed.product)) {
        throw new Error("Mobile route payload product is invalid.");
      }
      product = parseMobileProductKind(parsed.product);
      if (!product) {
        throw new Error("Mobile route payload product is invalid.");
      }
    }
    const routeValue = firstString(
      parsed.path,
      parsed.route,
      parsed.url,
      parsed.href,
    );
    const hostUrl = firstString(parsed.host_url, parsed.hostUrl);
    if (
      (routeValue && hasControlChars(routeValue)) ||
      (hostUrl && hasControlChars(hostUrl))
    ) {
      throw new Error(
        "Mobile route path must not contain spaces or control characters.",
      );
    }
    return normalizeRoutePayload({
      routeValue,
      hostUrl,
      product,
      expectedProduct,
      allowCodeParameter: adapter.allowRouteCodeParameter,
    });
  }

  if (hasControlChars(input)) {
    throw new Error(
      "Mobile route path must not contain spaces or control characters.",
    );
  }

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return undefined;
  const url = new URL(raw);
  if (url.protocol === "https:" || url.protocol === "http:") {
    if (
      (url.pathname === "/connect" || url.pathname === "/connect/") &&
      (url.searchParams.has("host_url") || url.searchParams.has("hostUrl"))
    ) {
      return undefined;
    }
    return normalizeRoutePayload({
      routeValue: raw,
      expectedProduct,
      allowCodeParameter: adapter.allowRouteCodeParameter,
    });
  }
  if (url.protocol !== `${adapter.mobileScheme.toLowerCase()}:`) {
    return undefined;
  }
  if (url.hostname !== "open" && url.hostname !== "route") {
    return undefined;
  }

  const routeParams = [
    ...url.searchParams.getAll("path"),
    ...url.searchParams.getAll("route"),
    ...url.searchParams.getAll("url"),
    ...url.searchParams.getAll("href"),
  ];
  if (routeParams.length > 1) {
    throw new Error("Mobile route link contains duplicate route parameters.");
  }
  const hostParams = [
    ...url.searchParams.getAll("host_url"),
    ...url.searchParams.getAll("hostUrl"),
  ];
  if (hostParams.length > 1) {
    throw new Error("Mobile route link contains duplicate host_url parameters.");
  }
  const productParams = url.searchParams.getAll("product");
  if (productParams.length > 1) {
    throw new Error("Mobile route link contains duplicate product parameters.");
  }
  let product: MobileProductKind | undefined;
  if (productParams.length === 1) {
    product = parseMobileProductKind(productParams[0]);
    if (!product) {
      throw new Error("Mobile route payload product is invalid.");
    }
  }

  return normalizeRoutePayload({
    routeValue:
      routeParams[0] ??
      (url.pathname ? `${url.pathname}${url.search}${url.hash}` : undefined),
    hostUrl: hostParams[0] ?? undefined,
    product,
    expectedProduct,
    allowCodeParameter: adapter.allowRouteCodeParameter,
  });
}

function normalizePayload(payload: {
  readonly hostUrl: string;
  readonly product?: MobileProductKind;
  readonly setupTicket?: string;
  readonly handoffNonce?: string;
}): MobileConnectPayload {
  return {
    hostUrl: normalizeHostUrl(payload.hostUrl),
    product: payload.product,
    setupTicket: payload.setupTicket,
    ...(payload.handoffNonce ? { handoffNonce: payload.handoffNonce } : {}),
  };
}

function assertExpectedCustomConnectTarget(
  url: URL,
  expectedScheme: string,
): void {
  const normalizedScheme = expectedScheme.toLowerCase();
  if (url.protocol !== `${normalizedScheme}:`) {
    throw new Error("Mobile connect link scheme does not match this app.");
  }
  if (
    url.hostname !== "connect" ||
    (url.pathname !== "" && url.pathname !== "/")
  ) {
    throw new Error("Unsupported mobile connect link.");
  }
}

function normalizeAllowedCallbackOrigins(
  origins: readonly string[] | undefined,
): Set<string> {
  const allowed = new Set<string>();
  if (!origins) return allowed;
  for (const origin of origins) {
    const trimmed = origin.trim();
    if (!trimmed || hasControlChars(trimmed)) continue;
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.protocol === "https:" &&
        parsed.hostname &&
        !parsed.username &&
        !parsed.password &&
        parsed.pathname === "/" &&
        !parsed.search &&
        !parsed.hash
      ) {
        allowed.add(parsed.origin);
      }
    } catch {
      // Ignore malformed origin entries fail-closed.
    }
  }
  return allowed;
}

function isAcceptedConnectProduct(
  adapter: Pick<
    MobileProductAdapter,
    "product" | "acceptAnyConnectProduct" | "acceptedConnectProducts"
  >,
  product: MobileProductKind,
): boolean {
  if (adapter.acceptAnyConnectProduct) return true;
  const accepted = new Set(adapter.acceptedConnectProducts ?? [adapter.product]);
  return accepted.has(product);
}

function readSingleOptionalCallbackToken(
  params: URLSearchParams,
  keys: readonly string[],
  label: string,
  maxLength: number,
): string | undefined {
  const values = keys.flatMap((key) => params.getAll(key));
  if (values.length === 0) return undefined;
  if (values.length > 1) {
    throw new Error(
      `Takosumi callback URL contains duplicate ${label} parameters.`,
    );
  }
  const value = values[0] ?? "";
  if (!value || value.length > maxLength || hasControlChars(value)) {
    throw new Error(`Takosumi callback ${label} is invalid.`);
  }
  return value;
}

function hasControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function normalizeRoutePayload(input: {
  readonly routeValue: string | undefined;
  readonly hostUrl?: string;
  readonly product?: MobileProductKind;
  readonly expectedProduct: MobileProductKind;
  readonly allowCodeParameter?: boolean;
}): MobileRoutePayload {
  if (input.product && input.product !== input.expectedProduct) {
    throw new Error("Mobile route payload product mismatch.");
  }
  const explicitHostUrl = input.hostUrl
    ? normalizeHostUrl(input.hostUrl)
    : undefined;
  if (!input.routeValue) throw new Error("Mobile route path is required.");

  const routeValue = input.routeValue.trim();
  let hostUrl = explicitHostUrl;
  let path: string;
  if (routeValue.startsWith("/") && !routeValue.startsWith("//")) {
    path = routeValue;
  } else {
    let routeUrl: URL;
    try {
      routeUrl = new URL(routeValue);
    } catch {
      throw new Error("Mobile route path must be an absolute same-origin path.");
    }
    // Only web URLs name a host route. Other schemes have an opaque origin
    // ("null"), which would otherwise be read as the host `https://null`.
    if (routeUrl.protocol !== "https:" && routeUrl.protocol !== "http:") {
      throw new Error("Mobile route URL must use http or https.");
    }
    const routeOrigin = normalizeHostUrl(routeUrl.origin);
    if (explicitHostUrl && routeOrigin !== explicitHostUrl) {
      throw new Error("Mobile route URL must stay on the route host.");
    }
    hostUrl = explicitHostUrl ?? routeOrigin;
    path = `${routeUrl.pathname}${routeUrl.search}${routeUrl.hash}`;
  }

  assertSafeMobileRoutePath(path, {
    allowCodeParameter: input.allowCodeParameter,
  });
  return {
    path,
    hostUrl,
    product: input.product,
  };
}

function isRouteLikeJson(value: Record<string, unknown>): boolean {
  const kind = firstString(value.kind, value.type, value.action);
  if (kind === "route" || kind === "open") return true;
  return Boolean(firstString(value.path, value.route, value.url, value.href));
}

function firstString(...values: readonly unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string");
}
