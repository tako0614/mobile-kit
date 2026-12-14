import type {
  HostDiscovery,
  MobileAccountSummary,
  MobileKnownHost,
  MobileProductAdapter,
  MobileSession,
  NativeBridge,
} from "./types.ts";
import { normalizeHostUrl } from "./url.ts";
import { requireMobileProductKey } from "./product-key.ts";

const knownHostsLimit = 8;

/**
 * True when this device has never signed in to `hostUrl`: it is neither a
 * saved account nor in the recent list (which only holds hosts signed in to).
 * A shell shows a warning before sign-in, since a link can name any host.
 */
export function isFirstTimeMobileHost(
  input: {
    readonly knownHosts: readonly Pick<MobileKnownHost, "hostUrl">[];
    readonly accounts: readonly Pick<MobileAccountSummary, "hostUrl">[];
  },
  hostUrl: string,
): boolean {
  let normalized: string;
  try {
    normalized = normalizeHostUrl(hostUrl);
  } catch {
    return true;
  }
  const same = (entry: { readonly hostUrl: string }) => {
    try {
      return normalizeHostUrl(entry.hostUrl) === normalized;
    } catch {
      return false;
    }
  };
  return !input.knownHosts.some(same) && !input.accounts.some(same);
}

export interface MobileKnownHostsStorageInput {
  readonly adapter: MobileProductAdapter;
  readonly nativeBridge: NativeBridge;
}

export interface RememberMobileKnownHostInput extends MobileKnownHostsStorageInput {
  readonly host: HostDiscovery | MobileSession | MobileKnownHost;
  readonly now?: () => Date;
}

export interface RemoveMobileKnownHostInput extends MobileKnownHostsStorageInput {
  readonly hostUrl: string;
}

export function mobileKnownHostsStorageKey(
  adapter: MobileProductAdapter,
): string {
  return `takosumi.mobile.${requireMobileProductKey(adapter.product)}.known-hosts`;
}

export async function loadMobileKnownHosts(
  input: MobileKnownHostsStorageInput,
): Promise<readonly MobileKnownHost[]> {
  const store = input.nativeBridge.storage;
  if (!store) return [];
  const raw = await store.get(mobileKnownHostsStorageKey(input.adapter));
  if (!raw) return [];
  try {
    return normalizeKnownHosts(JSON.parse(raw), input.adapter);
  } catch {
    return [];
  }
}

export async function rememberMobileKnownHost(
  input: RememberMobileKnownHostInput,
): Promise<readonly MobileKnownHost[]> {
  const store = input.nativeBridge.storage;
  if (!store) return [];
  const current = await loadMobileKnownHosts(input);
  const remembered = normalizeKnownHost(input.host, input.adapter, input.now);
  const next = [
    remembered,
    ...current.filter((host) => host.hostUrl !== remembered.hostUrl),
  ].slice(0, knownHostsLimit);
  await store.set(
    mobileKnownHostsStorageKey(input.adapter),
    JSON.stringify(next),
  );
  return next;
}

export async function removeMobileKnownHost(
  input: RemoveMobileKnownHostInput,
): Promise<readonly MobileKnownHost[]> {
  const store = input.nativeBridge.storage;
  if (!store) return [];
  const normalizedHostUrl = normalizeHostUrl(input.hostUrl);
  const next = (await loadMobileKnownHosts(input)).filter(
    (host) => host.hostUrl !== normalizedHostUrl,
  );
  await store.set(
    mobileKnownHostsStorageKey(input.adapter),
    JSON.stringify(next),
  );
  return next;
}

export async function clearMobileKnownHosts(
  input: MobileKnownHostsStorageInput,
): Promise<readonly MobileKnownHost[]> {
  const store = input.nativeBridge.storage;
  if (!store) return [];
  await store.delete(mobileKnownHostsStorageKey(input.adapter));
  return [];
}

function normalizeKnownHosts(
  value: unknown,
  adapter: MobileProductAdapter,
): readonly MobileKnownHost[] {
  if (!Array.isArray(value)) return [];
  const hosts = value
    .map((host) => normalizeKnownHostOrUndefined(host, adapter))
    .filter((host): host is MobileKnownHost => Boolean(host));
  const deduped = new Map<string, MobileKnownHost>();
  for (const host of hosts) {
    if (!deduped.has(host.hostUrl)) deduped.set(host.hostUrl, host);
  }
  return [...deduped.values()]
    .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
    .slice(0, knownHostsLimit);
}

function normalizeKnownHostOrUndefined(
  value: unknown,
  adapter: MobileProductAdapter,
): MobileKnownHost | undefined {
  if (!value || typeof value !== "object") return undefined;
  try {
    return normalizeKnownHost(value as Partial<MobileKnownHost>, adapter);
  } catch {
    return undefined;
  }
}

function normalizeKnownHost(
  value: HostDiscovery | MobileSession | Partial<MobileKnownHost>,
  adapter: MobileProductAdapter,
  now?: () => Date,
): MobileKnownHost {
  const product = extractKnownHostProduct(value, adapter.product);
  if (product !== adapter.product) {
    throw new Error("Known host product mismatch.");
  }
  const lastSeenAt = getOptionalString(value, "lastSeenAt");
  const label = getOptionalString(value, "label");
  return {
    hostUrl: normalizeHostUrl(value.hostUrl ?? ""),
    product: adapter.product,
    oidcIssuer:
      typeof value.oidcIssuer === "string" ? value.oidcIssuer : undefined,
    lastSeenAt: lastSeenAt ?? (now?.() ?? new Date()).toISOString(),
    label,
  };
}

function extractKnownHostProduct(
  value: HostDiscovery | MobileSession | Partial<MobileKnownHost>,
  fallback: MobileProductAdapter["product"],
): string {
  if (typeof value.product === "string") return value.product;
  if (value.product && typeof value.product === "object") {
    const discovery = value as HostDiscovery;
    return (
      discovery.detectedProduct ??
      discovery.product?.product ??
      discovery.expectedProduct ??
      fallback
    );
  }
  if ("detectedProduct" in value && typeof value.detectedProduct === "string") {
    return value.detectedProduct;
  }
  if ("expectedProduct" in value && typeof value.expectedProduct === "string") {
    return value.expectedProduct;
  }
  return fallback;
}

function getOptionalString(
  value: object,
  key: "label" | "lastSeenAt",
): string | undefined {
  const record = value as Record<string, unknown>;
  return typeof record[key] === "string" ? record[key] : undefined;
}
