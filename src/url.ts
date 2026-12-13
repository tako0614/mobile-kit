import type {
  MobileHostCenterSource,
  MobileHostableProductKind,
  MobileProductKind,
  MobileSession,
} from "./types.ts";
import {
  createTakosumiAppHandoffUrl,
  requireTakosumiAppHandoffNonce,
  TAKOSUMI_APP_HANDOFF_PUBLIC_PATH,
  TAKOSUMI_APP_INSTALL_SCHEME_MAX_LENGTH,
} from "./contract/app-handoff.ts";
import { requireMobileProductKey } from "./product-key.ts";

const DISALLOWED_HOST_INPUT_SCHEMES = new Set([
  "javascript",
  "data",
  "vbscript",
  "blob",
  "file",
  "about",
  "filesystem",
  "view-source",
  "mailto",
  "tel",
  "sms",
  "intent",
  "content",
  "ftp",
  "ws",
  "wss",
]);

function hasAsciiControlChars(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value);
}

function leadingSchemePrefix(raw: string): string | undefined {
  const match = /^([a-z][a-z0-9+.-]*):/iu.exec(raw);
  return match?.[1]?.toLowerCase();
}

export function constantTimeStringEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

export function normalizeHostUrl(input: string): string {
  if (hasAsciiControlChars(input)) {
    throw new Error("Host URL must not contain control characters.");
  }
  const raw = input.trim();
  if (!raw) throw new Error("Host URL is required.");

  const scheme = leadingSchemePrefix(raw);
  if (scheme && DISALLOWED_HOST_INPUT_SCHEMES.has(scheme)) {
    throw new Error("Host URL must use http or https.");
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw)
    ? raw
    : `https://${raw}`;
  const url = requireSecureWebUrl(withScheme, "Host URL");
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.origin;
}

export function isLoopbackHostUrl(input: string): boolean {
  try {
    const url = requireSecureWebUrl(input.trim(), "Host URL");
    return isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

export function requireSecureWebUrl(input: string, label: string): URL {
  if (hasAsciiControlChars(input)) {
    throw new Error(`${label} must not contain control characters.`);
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`${label} must be a valid URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`${label} must use http or https.`);
  }
  if (!url.hostname) {
    throw new Error(`${label} must include a host.`);
  }
  if (url.username || url.password) {
    throw new Error(`${label} must not include credentials.`);
  }
  if (url.protocol === "http:" && !isLoopbackHostname(url.hostname)) {
    throw new Error(
      `${label} must use https except for loopback development hosts.`,
    );
  }
  return url;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

export function hostEndpoint(hostUrl: string, path: string): string {
  const origin = normalizeHostUrl(hostUrl);
  const url = new URL(path, `${origin}/`);
  if (url.origin !== origin) {
    throw new Error("Host endpoint must stay on the connected host.");
  }
  return url.toString();
}

export function createMobileHostRouteUrl(
  session: MobileSession,
  routePath: string,
): string {
  if (!routePath.startsWith("/") || routePath.startsWith("//")) {
    throw new Error("Host route path must be an absolute same-origin path.");
  }
  const origin = normalizeHostUrl(session.hostUrl);
  const url = new URL(routePath, `${origin}/`);
  if (url.origin !== origin) {
    throw new Error("Host route path must stay on the connected host.");
  }
  return url.toString();
}

export interface MobileHostRouteHandoffInput {
  readonly session: MobileSession;
  readonly path: string;
  readonly url: string;
}

/**
 * Product-owned authenticated route handoff. The shared kit validates the
 * same-origin URL, but never opens it directly because an external browser
 * does not carry the mobile bearer session.
 */
export type MobileHostRouteHandoff = (
  input: MobileHostRouteHandoffInput,
) => Promise<void>;

export async function openMobileHostRoute(
  handoff: MobileHostRouteHandoff | undefined,
  session: MobileSession,
  routePath: string,
): Promise<void> {
  const url = createMobileHostRouteUrl(session, routePath);
  if (!handoff) {
    throw new Error("Mobile host route requires an authenticated handoff.");
  }
  await handoff({ session, path: routePath, url });
}

/**
 * Normalizes a custom Takosumi origin override to `https://<origin>/install`.
 * Strictly HTTPS-only (rejects `http:`, non-web schemes, credentials, and
 * control bytes) so self-hosted Takosumi instances work safely without locking
 * clients to a single default deployment.
 */
export function normalizeHostCenterInstallUrl(input: string): string {
  if (hasAsciiControlChars(input)) {
    throw new Error("Host Center origin must not contain control characters.");
  }
  const raw = input.trim();
  if (!raw) throw new Error("Host Center origin is required.");
  const scheme = leadingSchemePrefix(raw);
  if (scheme && DISALLOWED_HOST_INPUT_SCHEMES.has(scheme)) {
    throw new Error("Host Center origin must use https.");
  }
  const hasScheme = /^[a-z][a-z0-9+.-]*:/iu.test(raw);
  const looksLikeHostPort = /^[^/?#:@]+:\d+(?:[/?#]|$)/u.test(raw);
  const withScheme = hasScheme && !looksLikeHostPort ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new Error("Host Center origin must be a valid HTTPS URL.");
  }
  if (url.protocol !== "https:") {
    throw new Error("Host Center origin must use https.");
  }
  if (url.username || url.password) {
    throw new Error("Host Center origin must not include credentials.");
  }
  if (!url.hostname) {
    throw new Error("Host Center origin must include a host.");
  }
  return `${url.origin}${TAKOSUMI_APP_HANDOFF_PUBLIC_PATH}`;
}

/**
 * Generates a 32-character URL-safe random `handoff_nonce` matching
 * `^[A-Za-z0-9._-]{16,128}$` (192 bits of entropy).
 */
export function createHandoffNonce(cryptoSource: Crypto = crypto): string {
  const bytes = new Uint8Array(24);
  cryptoSource.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function createTakosumiHostCenterUrl(input: {
  readonly hostCenterUrl: string;
  readonly product: MobileHostableProductKind;
  readonly source: MobileHostCenterSource;
  readonly returnUri: string;
  readonly handoffNonce?: string;
}): string {
  return createTakosumiAppHandoffUrl({
    baseUrl: input.hostCenterUrl,
    ...input.source,
    product: requireMobileProductKey(input.product, "Host Center product"),
    returnUri: input.returnUri,
    handoffNonce: input.handoffNonce,
  });
}

export function createMobileConnectUrl(input: {
  readonly scheme: string;
  readonly hostUrl: string;
  readonly product: MobileProductKind;
  readonly setupTicket?: string;
  readonly handoffNonce?: string;
}): string {
  const url = new URL(`${input.scheme}://connect`);
  url.searchParams.set("host_url", normalizeHostUrl(input.hostUrl));
  url.searchParams.set("product", input.product);
  if (input.setupTicket) {
    if (hasAsciiControlChars(input.setupTicket)) {
      throw new Error("Mobile connect setup_ticket must not contain control characters.");
    }
    url.searchParams.set("setup_ticket", input.setupTicket);
  }
  if (input.handoffNonce) {
    url.searchParams.set(
      "handoff_nonce",
      requireTakosumiAppHandoffNonce(input.handoffNonce),
    );
  }
  const serialized = url.toString();
  if (serialized.length > TAKOSUMI_APP_INSTALL_SCHEME_MAX_LENGTH) {
    throw new Error("Mobile connect URL is too long.");
  }
  return serialized;
}
