import type { FetchLike, MobileSession } from "./types.ts";
import {
  NOTIFICATION_PUSHER_REGISTRATION_PATH,
  parseNotificationPusherDeleteRequest,
  parseNotificationPusherSetRequest,
  type NotificationPusher,
} from "./contract/notification-pushers.ts";
import { hostEndpoint, normalizeHostUrl } from "./url.ts";
import { sameOriginApiBaseUrl } from "./accounts.ts";
import { decodeWire, type WireDecoder } from "./wire.ts";

export { NOTIFICATION_PUSHER_REGISTRATION_PATH };

export interface MobileApiClient {
  readonly session: MobileSession;
  /**
   * Legacy unchecked JSON transport. New response-bearing routes should use
   * `wire` so producer data is validated before it enters application code.
   */
  readonly json: <T = unknown>(path: string, init?: RequestInit) => Promise<T>;
  readonly wire: <T>(
    path: string,
    decoder: WireDecoder<T>,
    init?: RequestInit,
  ) => Promise<T>;
}

export class MobileApiError extends Error {
  readonly status: number;
  readonly path: string;
  /** Host-supplied explanation, when the failure body carried one. */
  readonly detail: string | null;

  constructor(status: number, path: string, detail: string | null = null) {
    super(
      `Mobile API request failed: ${status} ${path}${detail ? ` - ${detail}` : ""}`,
    );
    this.name = "MobileApiError";
    this.status = status;
    this.path = path;
    this.detail = detail;
  }
}

export interface MobileHostNotificationPusherRegistrationInput {
  readonly session: MobileSession;
  readonly pusher: NotificationPusher;
  readonly scope?: string;
  readonly path?: string;
  readonly fetch?: FetchLike;
}

export interface MobileHostNotificationPusherUnregistrationInput {
  readonly session: MobileSession;
  readonly appId: string;
  readonly pushkey: string;
  readonly scope?: string;
  readonly path?: string;
  readonly fetch?: FetchLike;
}

/**
 * Resolves a request path for a session. With `apiBasePath`, the path is
 * relative to the API root the host advertised (`session.apiBaseUrl`), or to
 * `apiBasePath` on the host when none was advertised. The result always stays
 * on the session's own host, so a token is never sent to another origin.
 */
export function resolveMobileApiUrl(
  session: MobileSession,
  path: string,
  apiBasePath?: string,
): string {
  if (apiBasePath === undefined) return hostEndpoint(session.hostUrl, path);
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new Error("Mobile API path must be an absolute path.");
  }
  if (!apiBasePath.startsWith("/") || apiBasePath.startsWith("//")) {
    throw new Error("Mobile API base path must be an absolute path.");
  }
  const base =
    sameOriginApiBaseUrl(session.apiBaseUrl, session.hostUrl) ??
    `${normalizeHostUrl(session.hostUrl)}${apiBasePath.replace(/\/+$/u, "")}`;
  return hostEndpoint(session.hostUrl, `${base}${path}`);
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function createMobileApiClient(input: {
  readonly session: MobileSession;
  readonly fetch?: FetchLike;
  /**
   * Resolve request paths against the host's advertised API root, falling back
   * to this path on the host (for example `/api/v1`).
   */
  readonly apiBasePath?: string;
}): MobileApiClient {
  const fetcher = input.fetch ?? globalThis.fetch.bind(globalThis);
  const requestUrl = (path: string) =>
    resolveMobileApiUrl(input.session, path, input.apiBasePath);
  const requestJson = async (
    path: string,
    init: RequestInit = {},
  ): Promise<unknown> => {
    const headers = new Headers(init.headers);
    if (!headers.has("accept")) headers.set("accept", "application/json");
    if (!headers.has("authorization")) {
      headers.set(
        "authorization",
        `${input.session.tokenType} ${input.session.accessToken}`,
      );
    }
    // Authenticated Host API requests must never forward bearer credentials
    // through a redirect, including when a caller asks Fetch to follow it.
    const effectiveRedirect =
      init.redirect === "follow" ? "error" : (init.redirect ?? "error");
    const requestInit: RequestInit & { maxRedirections?: number } = {
      ...init,
      headers,
      redirect: effectiveRedirect,
    };
    if (effectiveRedirect === "error" || effectiveRedirect === "manual") {
      requestInit.maxRedirections = 0;
    }
    const response = await fetcher(requestUrl(path), requestInit);
    if (
      effectiveRedirect === "error" &&
      REDIRECT_STATUSES.has(response.status)
    ) {
      await cancelResponseBody(response);
      throw new TypeError("Unexpected redirect response.");
    }
    if (!response.ok) {
      throw new MobileApiError(
        response.status,
        reportedPath(path),
        await readErrorDetail(response),
      );
    }
    return await response.json();
  };
  // With an API root, report the path that was actually requested.
  const reportedPath = (path: string) => {
    if (input.apiBasePath === undefined) return path;
    const url = new URL(requestUrl(path));
    return `${url.pathname}${url.search}`;
  };
  return {
    session: input.session,
    async json<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
      return (await requestJson(path, init)) as T;
    },
    async wire<T>(
      path: string,
      decoder: WireDecoder<T>,
      init: RequestInit = {},
    ): Promise<T> {
      return decodeWire(decoder, await requestJson(path, init), requestUrl(path));
    },
  };
}

const MAX_ERROR_DETAIL_BYTES = 1024;

/**
 * Hosts explain rejections in the body (e.g. "pusher.data.url is not allowed by
 * this server"). Without this the shell can only show a bare status code, which
 * is indistinguishable from a network fault.
 */
async function readErrorDetail(response: Response): Promise<string | null> {
  let body: string;
  try {
    body = (await response.text()).slice(0, MAX_ERROR_DETAIL_BYTES);
  } catch {
    await cancelResponseBody(response);
    return null;
  }
  if (!body.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object") {
      const error = (parsed as { readonly error?: unknown }).error;
      if (typeof error === "string" && error.trim()) return error.trim();
    }
  } catch {
    // Not JSON; fall through to the raw body.
  }
  return body.trim();
}

export async function registerNotificationPusherWithHost(
  input: MobileHostNotificationPusherRegistrationInput,
): Promise<void> {
  const gatewayUrl = await resolveNotificationPusherGatewayUrl({
    session: input.session,
    fallbackGatewayUrl: input.pusher.data.url,
    path: input.path,
    fetch: input.fetch,
  });
  const pusher: NotificationPusher =
    gatewayUrl === input.pusher.data.url
      ? input.pusher
      : { ...input.pusher, data: { ...input.pusher.data, url: gatewayUrl } };
  const parsed = parseNotificationPusherSetRequest(
    {
      product: input.session.product,
      scope: input.scope,
      pusher,
    },
    { product: input.session.product },
  );
  if (!parsed.ok) throw invalidPusherError(parsed.error);

  const client = createMobileApiClient({
    session: input.session,
    fetch: input.fetch,
  });
  await client.json(
    input.path ?? resolveNotificationPusherEndpoint(input.session),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        product: input.session.product,
        ...(parsed.value.scope ? { scope: parsed.value.scope } : {}),
        pusher: parsed.value.pusher,
      }),
    },
  );
}

export async function unregisterNotificationPusherWithHost(
  input: MobileHostNotificationPusherUnregistrationInput,
): Promise<void> {
  const parsed = parseNotificationPusherDeleteRequest(
    {
      product: input.session.product,
      scope: input.scope,
      app_id: input.appId,
      pushkey: input.pushkey,
    },
    { product: input.session.product },
  );
  if (!parsed.ok) throw invalidPusherError(parsed.error);

  const client = createMobileApiClient({
    session: input.session,
    fetch: input.fetch,
  });
  await client.json(
    input.path ?? resolveNotificationPusherEndpoint(input.session),
    {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        product: input.session.product,
        ...(parsed.value.scope ? { scope: parsed.value.scope } : {}),
        app_id: parsed.value.appId,
        pushkey: parsed.value.pushkey,
      }),
    },
  );
}

export function resolveNotificationPusherEndpoint(
  session: Pick<MobileSession, "productEndpoints">,
): string {
  const endpoint = session.productEndpoints?.notificationPushers?.trim();
  return endpoint || NOTIFICATION_PUSHER_REGISTRATION_PATH;
}

export function resolveNotificationPusherConfigEndpoint(
  session: Pick<MobileSession, "productEndpoints">,
): string {
  return `${resolveNotificationPusherEndpoint(session).replace(/\/+$/u, "")}/config`;
}

/** Non-secret runtime push values advertised by the connected host. */
export interface HostNotificationPusherConfig {
  readonly gatewayUrl: string | null;
  readonly webPushPublicKey: string | null;
}

/**
 * The host answer is decoded through a value, not an `as` cast, so a host that
 * renames or retypes a field fails loudly here instead of silently degrading
 * to the shell's build-time gateway URL.
 */
export const HOST_NOTIFICATION_PUSHER_CONFIG_DECODER: WireDecoder<HostNotificationPusherConfig> =
  {
    document: "host notification pusher config",
    decode(value) {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("document must be a JSON object");
      }
      const record = value as Record<string, unknown>;
      return {
        gatewayUrl: decodeOptionalConfigString(record.gateway_url, "gateway_url"),
        webPushPublicKey: decodeOptionalConfigString(
          record.web_push_public_key,
          "web_push_public_key",
        ),
      };
    },
  };

function decodeOptionalConfigString(
  value: unknown,
  field: string,
): string | null {
  if (value == null) return null;
  if (typeof value !== "string") throw new Error(`${field} must be a string`);
  return nonEmptyString(value);
}

/**
 * Read the connected host's runtime pusher config. Returns null when the host
 * does not answer (older build, push disabled, offline), which is a fallback
 * condition rather than a registration failure.
 */
export async function fetchHostNotificationPusherConfig(input: {
  readonly session: MobileSession;
  readonly path?: string;
  readonly fetch?: FetchLike;
}): Promise<HostNotificationPusherConfig | null> {
  const path =
    input.path ?? resolveNotificationPusherConfigEndpoint(input.session);
  // Resolve eagerly so a cross-origin advertised endpoint still fails loudly
  // instead of being swallowed as "host did not answer".
  hostEndpoint(input.session.hostUrl, path);
  let body: unknown;
  try {
    body = await createMobileApiClient({
      session: input.session,
      fetch: input.fetch,
    }).json(path);
  } catch {
    return null;
  }
  // Decoded outside the catch above: "the host did not answer" is a fallback
  // condition, but "the host answered with a shape we do not understand" is a
  // producer/consumer disagreement and must not be silently swallowed.
  return decodeWire(
    HOST_NOTIFICATION_PUSHER_CONFIG_DECODER,
    body,
    hostEndpoint(input.session.hostUrl, path),
  );
}

/**
 * The host owns the gateway allowlist, so a host that advertises a gateway is
 * the deployment authority: one shell binary talks to many self-hosted servers
 * and a build-time URL cannot be right for all of them. The build-time value
 * stays as the fallback for hosts that predate the config endpoint.
 */
export async function resolveNotificationPusherGatewayUrl(input: {
  readonly session: MobileSession;
  readonly fallbackGatewayUrl?: string;
  readonly path?: string;
  readonly fetch?: FetchLike;
}): Promise<string> {
  const configPath = input.path
    ? `${input.path.replace(/\/+$/u, "")}/config`
    : resolveNotificationPusherConfigEndpoint(input.session);
  const config = await fetchHostNotificationPusherConfig({
    session: input.session,
    path: configPath,
    fetch: input.fetch,
  });
  const resolved =
    config?.gatewayUrl ?? nonEmptyString(input.fallbackGatewayUrl);
  if (!resolved) {
    throw new Error(
      "This host does not advertise a notification push gateway.",
    );
  }
  return resolved;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text ? text : null;
}

function invalidPusherError(input: {
  readonly error: string;
  readonly field?: string;
}): Error {
  const field = input.field ? ` (${input.field})` : "";
  return new Error(`Notification pusher is invalid${field}: ${input.error}`);
}

async function cancelResponseBody(response: Response): Promise<void> {
  const body = response.body;
  if (!body || body.locked) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve(body.cancel()).catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 250);
      }),
    ]);
  } catch {
    // Ignore stream cancellation failures on unread responses.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
