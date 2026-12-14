export const TAKOSUMI_APP_HANDOFF_PUBLIC_PATH = "/install" as const;
export const TAKOSUMI_APP_HANDOFF_DASHBOARD_PATH = "/new" as const;

/**
 * Custom URL scheme for the "install into your own home Takosumi" deep link.
 * Canonical spec: takosumi/docs/reference/app-handoff.md and
 * takos-control/docs/integration/app-install-roundtrip.md.
 */
export const TAKOSUMI_APP_INSTALL_SCHEME = "web+takosumi" as const;
export const TAKOSUMI_APP_INSTALL_SCHEME_ACTION = "install" as const;
export const TAKOSUMI_APP_INSTALL_SCHEME_BASE =
  `${TAKOSUMI_APP_INSTALL_SCHEME}:${TAKOSUMI_APP_INSTALL_SCHEME_ACTION}` as const;
export const TAKOSUMI_APP_INSTALL_HANDLER_TEMPLATE =
  `${TAKOSUMI_APP_HANDOFF_PUBLIC_PATH}?handoff=%s` as const;
export const TAKOSUMI_APP_INSTALL_SCHEME_MAX_LENGTH = 4096 as const;
export const TAKOSUMI_APP_HANDOFF_NONCE_PATTERN =
  /^[A-Za-z0-9._-]{16,128}$/;

export type TakosumiAppProductKey = string;

export interface TakosumiAppHandoff {
  readonly product: TakosumiAppProductKey;
  readonly returnUri: string;
  readonly handoffNonce?: string;
}

export interface CreateTakosumiAppHandoffUrlInput {
  /** Operator- or caller-owned install endpoint. Core never selects a host. */
  readonly baseUrl: string;
  readonly product?: TakosumiAppProductKey;
  readonly returnUri?: string;
  readonly handoffNonce?: string;
  readonly source?: string;
  readonly git?: string;
  readonly ref?: string;
  /** Git repository subtree captured by Source sync. Omitted means `.`. */
  readonly sourcePath?: string;
  /** OpenTofu module hint relative to the captured Source subtree. */
  readonly path?: string;
  readonly name?: string;
}

export interface CreateTakosumiAppConnectHrefInput {
  readonly handoff: TakosumiAppHandoff;
  readonly hostUrl: string;
  readonly runId?: string;
  readonly capsuleId?: string;
  readonly setupTicket?: string;
}

export type CreateTakosumiAppInstallSchemeInput = Omit<
  CreateTakosumiAppHandoffUrlInput,
  "baseUrl"
>;

export interface TakosumiAppInstallSchemeFields {
  readonly git?: string;
  readonly source?: string;
  readonly ref?: string;
  readonly sourcePath?: string;
  readonly path?: string;
  readonly name?: string;
  readonly product?: TakosumiAppProductKey;
  readonly returnUri?: string;
  readonly handoffNonce?: string;
}

export interface TakosumiInstallHandoff extends TakosumiAppInstallSchemeFields {
  /**
   * Normalized `https://<host>` origin when received from a Universal Link or
   * Android App Link (`https://<host>/install?...`). Undefined for host-agnostic
   * `takosumi://install?...` links.
   */
  readonly targetHostUrl?: string;
  /** Canonical same-origin `/install?...` route built only from validated fields. */
  readonly installPath: string;
}

export function takosumiAppHandoffFromSearch(
  search: string,
): TakosumiAppHandoff | undefined {
  const params = new URLSearchParams(
    search.startsWith("?") ? search : `?${search}`,
  );
  if (
    params.getAll("product").length > 1 ||
    params.getAll("return_uri").length > 1 ||
    params.getAll("handoff_nonce").length > 1
  ) {
    return undefined;
  }
  const product = parseTakosumiAppProductKey(params.get("product"));
  if (!product) return undefined;
  const returnUri = parseTakosumiAppReturnUri(params.get("return_uri"));
  if (!returnUri) return undefined;
  const rawNonce = params.get("handoff_nonce");
  if (rawNonce == null) return { product, returnUri };
  const handoffNonce = parseTakosumiAppHandoffNonce(rawNonce);
  if (!handoffNonce) return undefined;
  return { product, returnUri, handoffNonce };
}

export function appendTakosumiAppHandoff(
  path: string | undefined,
  handoff: TakosumiAppHandoff | undefined,
): string | undefined {
  if (!path || !handoff) return path;
  if (!path.startsWith("/") || path.startsWith("//") || hasUnsafeBytes(path)) {
    return path;
  }
  const product = parseTakosumiAppProductKey(handoff.product);
  const returnUri = parseTakosumiAppReturnUri(handoff.returnUri);
  if (!product || !returnUri) return path;
  let handoffNonce: string | undefined;
  if (handoff.handoffNonce !== undefined) {
    handoffNonce = parseTakosumiAppHandoffNonce(handoff.handoffNonce);
    if (!handoffNonce) return path;
  }

  try {
    const base = "https://takosumi.invalid";
    const url = new URL(path, base);
    if (url.origin !== base) return path;
    url.searchParams.set("product", product);
    url.searchParams.set("return_uri", returnUri);
    if (handoffNonce) {
      url.searchParams.set("handoff_nonce", handoffNonce);
    } else {
      url.searchParams.delete("handoff_nonce");
    }
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return path;
  }
}

export function createTakosumiAppHandoffUrl(
  input: CreateTakosumiAppHandoffUrlInput,
): string {
  if (typeof input.baseUrl !== "string" || hasUnsafeBytes(input.baseUrl)) {
    throw new Error("App handoff baseUrl is invalid.");
  }
  const url = new URL(input.baseUrl.trim());
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new Error("App handoff baseUrl must use https.");
  }
  if (!url.hostname || url.username || url.password || url.hash) {
    throw new Error("App handoff baseUrl is invalid.");
  }
  // Normalize supported Host Center entry paths (`/`, `/install`, `/install/`,
  // and legacy `/new`, `/new/`) to the canonical `/install` path, and fail
  // closed on unsupported paths that `parseTakosumiInstallHandoffUrl` rejects.
  if (
    url.pathname === "/" ||
    url.pathname === TAKOSUMI_APP_HANDOFF_PUBLIC_PATH ||
    url.pathname === `${TAKOSUMI_APP_HANDOFF_PUBLIC_PATH}/` ||
    url.pathname === TAKOSUMI_APP_HANDOFF_DASHBOARD_PATH ||
    url.pathname === `${TAKOSUMI_APP_HANDOFF_DASHBOARD_PATH}/`
  ) {
    url.pathname = TAKOSUMI_APP_HANDOFF_PUBLIC_PATH;
  } else {
    throw new Error("App handoff baseUrl path is not supported.");
  }
  // Drop any query parameters carried by the configured baseUrl so emitted
  // `/install` links contain only the strict 9-parameter protocol vocabulary.
  url.search = "";
  const source = optionalPackedSource(input.source, "App handoff source");
  const git = optionalGitUrl(input.git, "App handoff git");
  if (source && git) {
    throw new Error("App handoff URL requires exactly one of git or source.");
  }
  if (!source && !git) {
    throw new Error("App handoff URL requires git or source.");
  }
  const sourcePath = optionalInstallDirectoryPath(
    input.sourcePath,
    "App handoff sourcePath",
  );
  const path = optionalInstallDirectoryPath(input.path, "App handoff path");
  const ref = optionalBoundedQueryValue(input.ref, "App handoff ref", 512);
  const name = optionalBoundedQueryValue(input.name, "App handoff name", 96);
  if (source?.hasSubdir && path) {
    throw new Error("App handoff path conflicts with packed source subdirectory.");
  }
  if (source?.hasRef && ref) {
    throw new Error("App handoff ref conflicts with packed source ref.");
  }

  if (input.handoffNonce != null && (!input.product || !input.returnUri)) {
    throw new Error(
      "App handoff handoff_nonce requires product and return_uri.",
    );
  }
  if (input.product || input.returnUri) {
    const product = requireTakosumiAppProductKey(
      input.product ?? "",
      "App handoff product",
    );
    url.searchParams.set("product", product);
    url.searchParams.set(
      "return_uri",
      requireTakosumiAppReturnUri(input.returnUri ?? ""),
    );
    if (input.handoffNonce != null) {
      url.searchParams.set(
        "handoff_nonce",
        requireTakosumiAppHandoffNonce(input.handoffNonce),
      );
    }
  }
  if (source) url.searchParams.set("source", source.value);
  if (!source && git) url.searchParams.set("git", git);
  if (ref) url.searchParams.set("ref", ref);
  if (sourcePath) url.searchParams.set("sourcePath", sourcePath);
  if (path) url.searchParams.set("path", path);
  if (name) url.searchParams.set("name", name);
  const serialized = url.toString();
  if (serialized.length > TAKOSUMI_APP_INSTALL_SCHEME_MAX_LENGTH) {
    throw new Error("App handoff URL is too long.");
  }
  return serialized;
}

export function createTakosumiAppConnectHref(
  input: CreateTakosumiAppConnectHrefInput,
): string | undefined {
  const product = parseTakosumiAppProductKey(input.handoff.product);
  const returnUri = parseTakosumiAppReturnUri(input.handoff.returnUri);
  const hostUrl = normalizeTakosumiAppHandoffHostUrl(input.hostUrl);
  if (!product || !returnUri || !hostUrl) return undefined;
  let handoffNonce: string | undefined;
  if (input.handoff.handoffNonce !== undefined) {
    handoffNonce = parseTakosumiAppHandoffNonce(input.handoff.handoffNonce);
    if (!handoffNonce) return undefined;
  }

  let runId: string | undefined;
  if (input.runId !== undefined) {
    runId = parseBoundedControlFreeToken(input.runId, 256);
    if (!runId) return undefined;
  }
  let capsuleId: string | undefined;
  if (input.capsuleId !== undefined) {
    capsuleId = parseBoundedControlFreeToken(input.capsuleId, 256);
    if (!capsuleId) return undefined;
  }
  let setupTicket: string | undefined;
  if (input.setupTicket !== undefined) {
    setupTicket = parseBoundedControlFreeToken(input.setupTicket, 512);
    if (!setupTicket) return undefined;
  }

  const url = new URL(returnUri);
  url.searchParams.set("host_url", hostUrl);
  url.searchParams.set("product", product);
  if (runId) url.searchParams.set("run_id", runId);
  if (capsuleId) url.searchParams.set("capsule_id", capsuleId);
  if (setupTicket) url.searchParams.set("setup_ticket", setupTicket);
  if (handoffNonce) url.searchParams.set("handoff_nonce", handoffNonce);
  const serialized = url.toString();
  if (serialized.length > TAKOSUMI_APP_INSTALL_SCHEME_MAX_LENGTH) {
    return undefined;
  }
  return serialized;
}

export function createTakosumiAppInstallScheme(
  input: CreateTakosumiAppInstallSchemeInput,
): string {
  const source = optionalPackedSource(input.source, "Install scheme source");
  const git = optionalGitUrl(input.git, "Install scheme git");
  if (source && git) {
    throw new Error("Install scheme requires exactly one of git or source.");
  }
  if (!source && !git) {
    throw new Error("Install scheme requires git or source.");
  }
  const sourcePath = optionalInstallDirectoryPath(
    input.sourcePath,
    "Install scheme sourcePath",
  );
  const path = optionalInstallDirectoryPath(input.path, "Install scheme path");
  const ref = optionalBoundedQueryValue(input.ref, "Install scheme ref", 512);
  const name = optionalBoundedQueryValue(input.name, "Install scheme name", 96);
  if (source?.hasSubdir && path) {
    throw new Error(
      "Install scheme path conflicts with packed source subdirectory.",
    );
  }
  if (source?.hasRef && ref) {
    throw new Error("Install scheme ref conflicts with packed source ref.");
  }
  if (input.handoffNonce != null && (!input.product || !input.returnUri)) {
    throw new Error(
      "Install scheme handoff_nonce requires product and return_uri.",
    );
  }
  const url = new URL(TAKOSUMI_APP_INSTALL_SCHEME_BASE);
  if (input.product || input.returnUri) {
    url.searchParams.set(
      "product",
      requireTakosumiAppProductKey(input.product ?? "", "Install scheme product"),
    );
    url.searchParams.set(
      "return_uri",
      requireTakosumiAppReturnUri(input.returnUri ?? ""),
    );
    if (input.handoffNonce != null) {
      url.searchParams.set(
        "handoff_nonce",
        requireTakosumiAppHandoffNonce(input.handoffNonce),
      );
    }
  }
  if (source) url.searchParams.set("source", source.value);
  if (!source && git) url.searchParams.set("git", git);
  if (ref) url.searchParams.set("ref", ref);
  if (sourcePath) url.searchParams.set("sourcePath", sourcePath);
  if (path) url.searchParams.set("path", path);
  if (name) url.searchParams.set("name", name);
  const serialized = url.toString();
  if (serialized.length > TAKOSUMI_APP_INSTALL_SCHEME_MAX_LENGTH) {
    throw new Error("Install scheme URL is too long.");
  }
  return serialized;
}

export function parseTakosumiAppInstallScheme(
  raw: unknown,
): TakosumiAppInstallSchemeFields | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > TAKOSUMI_APP_INSTALL_SCHEME_MAX_LENGTH ||
    hasUnsafeBytes(trimmed)
  ) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== `${TAKOSUMI_APP_INSTALL_SCHEME}:`) return undefined;
  if (url.pathname !== TAKOSUMI_APP_INSTALL_SCHEME_ACTION) return undefined;
  if (url.hash) return undefined;
  return parseWhitelistedInstallSearchParams(url.searchParams);
}

/**
 * Parse an incoming Takosumi `/install` handoff URL from either:
 * - an HTTPS Universal Link / Android App Link (`https://<host>/install?...`), or
 * - the Takosumi app custom scheme (`takosumi://install?...`).
 *
 * Enforces the strict 9-parameter whitelist from `app-install-roundtrip.md` and
 * fails closed if any recognized parameter is malformed, duplicated, or paired
 * improperly (`product` with `return_uri`, `handoff_nonce` only with both).
 */
export function parseTakosumiInstallHandoffUrl(
  raw: unknown,
): TakosumiInstallHandoff | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > TAKOSUMI_APP_INSTALL_SCHEME_MAX_LENGTH ||
    hasUnsafeBytes(trimmed)
  ) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.hash) return undefined;

  let targetHostUrl: string | undefined;
  if (url.protocol === "https:") {
    if (!url.hostname) return undefined;
    if (
      url.pathname !== TAKOSUMI_APP_HANDOFF_PUBLIC_PATH &&
      url.pathname !== `${TAKOSUMI_APP_HANDOFF_PUBLIC_PATH}/`
    ) {
      return undefined;
    }
    targetHostUrl = normalizeTakosumiAppHandoffHostUrl(url.origin);
    if (!targetHostUrl) return undefined;
  } else if (url.protocol === "takosumi:") {
    if (url.hostname !== TAKOSUMI_APP_INSTALL_SCHEME_ACTION) return undefined;
    if (url.pathname !== "" && url.pathname !== "/") return undefined;
  } else {
    return undefined;
  }

  const fields = parseWhitelistedInstallSearchParams(url.searchParams);
  if (!fields) return undefined;

  const routeParams = new URLSearchParams();
  if (fields.source) routeParams.set("source", fields.source);
  if (!fields.source && fields.git) routeParams.set("git", fields.git);
  if (fields.ref) routeParams.set("ref", fields.ref);
  if (fields.sourcePath) routeParams.set("sourcePath", fields.sourcePath);
  if (fields.path) routeParams.set("path", fields.path);
  if (fields.name) routeParams.set("name", fields.name);
  if (fields.product && fields.returnUri) {
    routeParams.set("product", fields.product);
    routeParams.set("return_uri", fields.returnUri);
    if (fields.handoffNonce) {
      routeParams.set("handoff_nonce", fields.handoffNonce);
    }
  }

  return {
    ...(targetHostUrl ? { targetHostUrl } : {}),
    ...fields,
    installPath: `${TAKOSUMI_APP_HANDOFF_PUBLIC_PATH}?${routeParams.toString()}`,
  };
}

export function parseTakosumiAppHandoffNonce(
  value: unknown,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value) return undefined;
  return TAKOSUMI_APP_HANDOFF_NONCE_PATTERN.test(trimmed) ? trimmed : undefined;
}

export function requireTakosumiAppHandoffNonce(value: string): string {
  const nonce = parseTakosumiAppHandoffNonce(value);
  if (nonce) return nonce;
  throw new Error("App handoff handoff_nonce is invalid.");
}

export function parseTakosumiAppProductKey(
  value: unknown,
): TakosumiAppProductKey | undefined {
  const raw = parseBoundedString(value, 64);
  if (!raw) return undefined;
  return /^[a-z0-9][a-z0-9._:-]{0,63}$/.test(raw) ? raw : undefined;
}

export function isTakosumiAppProductKey(
  value: unknown,
): value is TakosumiAppProductKey {
  return parseTakosumiAppProductKey(value) !== undefined;
}

export function requireTakosumiAppProductKey(
  value: string,
  label = "App handoff product",
): TakosumiAppProductKey {
  const product = parseTakosumiAppProductKey(value);
  if (product) return product;
  throw new Error(`${label} key is invalid.`);
}

/**
 * Script-capable schemes that must never reach an anchor `href`. A return_uri is
 * rendered as a link, and the authority form of these schemes survives URL
 * parsing: `javascript://x/%0Aalert(1)//` keeps `javascript:` as its protocol,
 * and the connect payload appended after it lands behind the `//` line comment,
 * so the click executes in the host origin. A client scheme
 * (`notesapp://connect`) stays allowed.
 */
const UNSAFE_LINK_PROTOCOLS = new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "blob:",
  "file:",
  "about:",
  "filesystem:",
  "view-source:",
]);

/**
 * True when a value is safe to place in an anchor `href`. Fail-closed: an
 * unparseable value, a control byte, or a script-capable scheme is not safe.
 * Site-relative paths stay allowed so ordinary in-app links pass unchanged.
 */
export function isSafeLinkHref(value: unknown): boolean {
  if (typeof value !== "string" || hasUnsafeBytes(value)) return false;
  const raw = value.trim();
  if (!raw) return false;
  if (raw.startsWith("/") && !raw.startsWith("//")) return true;
  try {
    return !UNSAFE_LINK_PROTOCOLS.has(new URL(raw).protocol.toLowerCase());
  } catch {
    // A relative value with no base is not a scheme, so it cannot be one of
    // the script-capable schemes above.
    return !/^[a-z][a-z0-9+.-]*:/i.test(raw);
  }
}

const UNSAFE_RETURN_URI_PROTOCOLS = new Set([
  ...UNSAFE_LINK_PROTOCOLS,
  "intent:",
  "content:",
  "mailto:",
  "tel:",
  "sms:",
  "facetime:",
  "itms:",
  "itms-apps:",
  "itms-services:",
  "market:",
  "app-settings:",
  "prefs:",
  "shortcuts:",
  "ftp:",
  "ws:",
  "wss:",
  "takosumi:",
  "web+takosumi:",
]);

export function parseTakosumiAppReturnUri(value: unknown): string | undefined {
  if (typeof value !== "string" || hasUnsafeBytes(value)) return undefined;
  const raw = parseBoundedString(value, 2048);
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (!/^[a-z][a-z0-9+.-]*:$/.test(url.protocol)) return undefined;
  if (UNSAFE_RETURN_URI_PROTOCOLS.has(url.protocol)) return undefined;
  if (url.username || url.password || url.search || url.hash) {
    return undefined;
  }
  if (url.protocol === "https:") return url.toString();
  if (url.protocol === "http:") return undefined;
  if (!raw.match(/^[a-z][a-z0-9+.-]*:\/\//i)) return undefined;
  if (!url.hostname && !url.pathname.replace(/^\/+/, "")) return undefined;
  return url.toString();
}

export function requireTakosumiAppReturnUri(value: string): string {
  const returnUri = parseTakosumiAppReturnUri(value);
  if (returnUri) return returnUri;
  throw new Error("App handoff return_uri is invalid.");
}

export function normalizeTakosumiAppHandoffHostUrl(
  value: string,
): string | undefined {
  if (typeof value !== "string" || hasUnsafeBytes(value)) return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:") return undefined;
    if (!url.hostname || url.username || url.password) return undefined;
    url.pathname = "/";
    url.search = "";
    url.hash = "";
    return url.origin;
  } catch {
    return undefined;
  }
}

export function takosumiAppProductLabel(product: string): string {
  return product
    .split(/[-_.:]+/u)
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join(" ");
}

function parseWhitelistedInstallSearchParams(
  params: URLSearchParams,
): TakosumiAppInstallSchemeFields | undefined {
  const allowed = new Set([
    "source",
    "git",
    "ref",
    "sourcePath",
    "path",
    "name",
    "product",
    "return_uri",
    "handoff_nonce",
  ]);
  for (const key of params.keys()) {
    if (!allowed.has(key) || params.getAll(key).length !== 1) return undefined;
  }

  let invalid = false;
  const field = (key: string): string | undefined => {
    if (!params.has(key)) return undefined;
    const raw = params.get(key) ?? undefined;
    const value = safeQueryValue(raw);
    if (!value || value !== raw) {
      invalid = true;
      return undefined;
    }
    return value;
  };

  const rawSource = field("source");
  const rawGit = field("git");
  const ref = field("ref");
  const sourcePath = field("sourcePath");
  const path = field("path");
  const name = field("name");
  const parsedSource =
    rawSource !== undefined ? parsePackedSource(rawSource) : undefined;
  const git = rawGit !== undefined ? parseHttpsGitUrl(rawGit) : undefined;
  if (
    (rawSource !== undefined && !parsedSource) ||
    (rawGit !== undefined && !git) ||
    (ref !== undefined && ref.length > 512) ||
    (name !== undefined && name.length > 96) ||
    (sourcePath !== undefined &&
      !isCanonicalRepositoryDirectoryPath(sourcePath)) ||
    (path !== undefined && !isCanonicalRepositoryDirectoryPath(path)) ||
    (parsedSource?.hasSubdir && path !== undefined) ||
    (parsedSource?.hasRef && ref !== undefined)
  ) {
    invalid = true;
  }
  const source = parsedSource?.value;

  let product: TakosumiAppProductKey | undefined;
  if (params.has("product")) {
    product = parseTakosumiAppProductKey(params.get("product"));
    if (!product) invalid = true;
  }
  let returnUri: string | undefined;
  if (params.has("return_uri")) {
    returnUri = parseTakosumiAppReturnUri(params.get("return_uri"));
    if (!returnUri) invalid = true;
  }
  let handoffNonce: string | undefined;
  if (params.has("handoff_nonce")) {
    handoffNonce = parseTakosumiAppHandoffNonce(params.get("handoff_nonce"));
    if (!handoffNonce) invalid = true;
  }

  if (invalid) return undefined;
  if (source && git) return undefined;
  if (!source && !git) return undefined;
  if (Boolean(product) !== Boolean(returnUri)) return undefined;
  if (handoffNonce && (!product || !returnUri)) return undefined;

  return {
    ...(git ? { git } : {}),
    ...(source ? { source } : {}),
    ...(ref ? { ref } : {}),
    ...(sourcePath ? { sourcePath } : {}),
    ...(path ? { path } : {}),
    ...(name ? { name } : {}),
    ...(product ? { product } : {}),
    ...(returnUri ? { returnUri } : {}),
    ...(handoffNonce ? { handoffNonce } : {}),
  };
}

function parseBoundedString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  return trimmed;
}

function safeQueryValue(value: string | undefined): string | undefined {
  const parsed = parseBoundedString(value, 4096);
  if (!parsed || hasUnsafeBytes(parsed)) return undefined;
  return parsed;
}

function optionalBoundedQueryValue(
  value: string | undefined,
  label: string,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined;
  const parsed = safeQueryValue(value);
  if (!parsed || parsed !== value) throw new Error(`${label} is invalid.`);
  if (parsed.length > maxLength) throw new Error(`${label} is too long.`);
  return parsed;
}

function optionalGitUrl(
  value: string | undefined,
  label: string,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = parseHttpsGitUrl(trimmed);
  if (!parsed || trimmed !== value) throw new Error(`${label} is invalid.`);
  return parsed;
}

function optionalPackedSource(
  value: string | undefined,
  label: string,
): ParsedPackedSource | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = parsePackedSource(trimmed);
  if (!parsed || trimmed !== value) throw new Error(`${label} is invalid.`);
  return parsed;
}

interface ParsedPackedSource {
  readonly value: string;
  readonly hasSubdir: boolean;
  readonly hasRef: boolean;
}

function parseHttpsGitUrl(value: string): string | undefined {
  if (
    !value ||
    value.trim() !== value ||
    !value.startsWith("https://") ||
    value.length > 2048 ||
    hasUnsafeBytes(value)
  ) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname === "/" ||
    url.pathname.length <= 1
  ) {
    return undefined;
  }
  return value;
}

function parsePackedSource(value: string): ParsedPackedSource | undefined {
  if (
    !value ||
    value.trim() !== value ||
    value.length > 2048 ||
    hasUnsafeBytes(value) ||
    !value.startsWith("git::")
  ) {
    return undefined;
  }
  const rest = value.slice("git::".length);
  if (rest.includes("#")) return undefined;

  let baseAndSubdir = rest;
  let hasRef = false;
  const queryIndex = rest.indexOf("?");
  if (queryIndex >= 0) {
    baseAndSubdir = rest.slice(0, queryIndex);
    const query = rest.slice(queryIndex + 1);
    const params = new URLSearchParams(query);
    const keys = [...params.keys()];
    if (keys.length !== 1 || keys[0] !== "ref" || params.getAll("ref").length !== 1) {
      return undefined;
    }
    const refValue = params.get("ref");
    if (
      !refValue ||
      refValue.trim() !== refValue ||
      refValue.length > 512 ||
      hasUnsafeBytes(refValue)
    ) {
      return undefined;
    }
    hasRef = true;
  }

  if (!baseAndSubdir.startsWith("https://")) return undefined;
  let gitPart = baseAndSubdir;
  let hasSubdir = false;
  const subdirIndex = baseAndSubdir.indexOf("//", "https://".length);
  if (subdirIndex >= 0) {
    gitPart = baseAndSubdir.slice(0, subdirIndex);
    const subdir = baseAndSubdir.slice(subdirIndex + 2);
    if (!isCanonicalRepositoryDirectoryPath(subdir)) return undefined;
    hasSubdir = true;
  }
  if (!parseHttpsGitUrl(gitPart)) return undefined;
  return { value, hasSubdir, hasRef };
}

function optionalQueryValue(
  value: string | undefined,
  label: string,
): string | undefined {
  if (value === undefined) return undefined;
  const parsed = safeQueryValue(value);
  if (!parsed) throw new Error(`${label} is invalid.`);
  if (parsed !== value) throw new Error(`${label} is invalid.`);
  return parsed;
}

function optionalInstallDirectoryPath(
  value: string | undefined,
  label: string,
): string | undefined {
  const parsed = optionalQueryValue(value, label);
  if (parsed === undefined) return undefined;
  if (!isCanonicalRepositoryDirectoryPath(parsed)) {
    throw new Error(`${label} is invalid.`);
  }
  return parsed;
}

function isCanonicalRepositoryDirectoryPath(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !value ||
    value.trim() !== value ||
    value.length > 1_024 ||
    value.startsWith("/") ||
    value.startsWith("./") ||
    value.endsWith("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    /^[A-Za-z]:/u.test(value)
  ) {
    return false;
  }
  if (value === ".") return true;
  return !value
    .split("/")
    .some((segment) => !segment || segment === "." || segment === "..");
}

function parseBoundedControlFreeToken(
  value: unknown,
  maxLength: number,
): string | undefined {
  const parsed = parseBoundedString(value, maxLength);
  if (!parsed || parsed !== value || hasUnsafeBytes(parsed)) return undefined;
  return parsed;
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.$/, "");
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "[::1]" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

function hasUnsafeBytes(value: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(value);
}
