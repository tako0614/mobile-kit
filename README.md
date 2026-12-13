# mobile-kit

mobile-kit is the product-agnostic mobile foundation for clients backed by a Takosumi-managed host.

It consumes the generic Takosumi App Handoff Protocol; it does not define a mobile-only install protocol. Host discovery, connection URLs, Host Center links, and OIDC PKCE helpers live in Takosumi-owned code so product mobile shells can stay thin and mostly identical. The kit does not know product names; a product is a validated key supplied by the app adapter.

In this package, "shared" means reusable mobile foundation owned by
mobile-kit. It does not mean product shells share product code directly.
Mobile clients should depend on the same typed foundation seams, then keep
app-specific API clients and native plugin choices inside their own product
shell.

The package intentionally does not own native push, calls, or product UI. Those belong in the product mobile shell or native plugin layer and should call this package for host and identity setup.

## What it gives you

- host URL normalization, discovery, and capability lookup
- OIDC PKCE authorization URLs, token exchange, and session storage through the
  native bridge
- a recent-host list so users reconnect without retyping URLs
- product mobile route parsing for deep links and push taps
- Takosumi App Handoff / Host Center link building
- a shared shell UI for connection, auth, session, and recent hosts
- a shared Tauri mobile doctor your product shell can run from its own package

The full list is under [Current Surface](#current-surface).

## Getting started

Add the package from an adjacent checkout and run its checks:

```sh
bun install
bun run check
bun run test
```

From a product mobile package, run the shared doctor as shown in
[Checks](#checks).

## Host-First Product Surface Rule

Product mobile shells should not rebuild every host screen as native UI. The
default path is:

- use the shared shell for connection, auth, session, recent hosts, push,
  deep-link, secure storage, biometric unlock, QR, and host shortcuts
- open mature host screens through route handoff / in-app browser, especially
  list, settings, admin, detail, and management views that already exist on the
  host
- add product-local native UI only for high-frequency mobile actions, compact
  previews, short capture flows, device-backed flows, or foreground push/deep
  link handling
- when a behavior is product-agnostic, implement the shared seam here and wire
  it from each product shell that needs it instead of adding one-off product
  code
- when a behavior is product-specific, keep only the typed host API client in
  that product shell and fall back to host handoff for the full workflow

This keeps product mobile code structurally similar without forcing
mobile-kit to know product nouns or duplicating complete web screens in native
UI.

## Current Surface

- Normalize host URLs and app handoff payloads. Remote HTTP hosts are rejected;
  HTTP is limited to loopback development while normal hosts require HTTPS.
  ASCII control characters and unsafe non-web schemes (`javascript:`, `data:`,
  `intent:`, `file:`, etc.) are rejected before URL parsing.
- **Takosumi App Install Roundtrip**: build safe `/install` launch URLs via
  `createHostCenterHref` / `controller.openHostCenter` with product source
  coordinates (`git`, optional `path`), `<scheme>://connect` `return_uri`, and a
  192-bit single-use `handoff_nonce` (30-minute TTL). Launch uses
  `NativeBridge.openSystemUrl` (OS handler without an in-app browser sheet) so
  iOS Universal Links and Android App Links route to an installed Takosumi app
  and fall back cleanly to the system browser when absent. Supports an opt-in
  self-hosted Takosumi HTTPS origin override (`normalizeHostCenterInstallUrl`).
- **Strict callback & deep-link validation**:
  - `parseMobileConnectInput(input)` stays unary (safe for `Array.map`) and
    parses plain host URLs, custom-scheme connect links, and JSON QR payloads
    while rejecting parameter pollution (duplicate `host_url`, `product`,
    `setup_ticket`, `handoff_nonce`), unsafe schemes, credentials, fragments,
    and malformed product keys.
  - `parseMobileConnectInputWithOptions(input, { expectedScheme })` adds
    app-scheme and `connect`-action enforcement for incoming launch payloads.
  - `parseTakosumiConnectCallback` enforces strict Takosumi return callbacks
    (`<mobileScheme>://connect` or explicitly allowlisted HTTPS Universal Link
    origins), product allowlist, HTTPS host origin (loopback opt-in only), and
    constant-time one-time `handoff_nonce` verification
    (`verifyTakosumiHandoffNonce`), never auto-signing in.
  - `parseTakosumiInstallHandoffUrl` enforces the strict 9-parameter whitelist
    for `/install` and `takosumi://install`, and all install/connect URL
    builders enforce the 4,096-character serialized length ceiling.
- **Error classification & retry recovery**: `classifyMobileError` and
  `isRetryableMobileError` separate aborted, auth-expired, transient
  network/5xx, capability-mismatch, and invalid-input errors. Transient
  discovery failures during a roundtrip retain the pending host and
  `handoff_nonce` so explicit retry recovers cleanly without losing verification.
- Parse product mobile route payloads such as `notesapp://open?path=/notes` and
  `chatapp://open?url=https://host.example/rooms` so native deep
  links and push taps can open same-origin host routes through the current
  mobile session.
- Preserve App Handoff setup payloads through discovery state.
- Discover hosts through `/.well-known/<product>` and, for Takosumi-shaped
  hosts, `/.well-known/takosumi` (read once when it is the product document).
  The retired `/v1/capabilities` document is no longer requested. A host's
  `apiBaseUrl` is kept only when it is on the host's own origin, and
  `createMobileApiClient({ session, apiBasePath })` resolves request paths
  against it (falling back to `apiBasePath` on the host).
- Build OIDC authorization URLs and token exchanges with PKCE material. The
  issuer must be advertised explicitly; discovery validates issuer equality,
  required endpoints, and HTTPS endpoint transport. OIDC callback parsing
  rejects fragments, control characters, duplicate query parameters
  (`code`/`state`/`iss`/`error`), and verifies `state` in constant time.
  `isOidcCallbackPayload` stays unary and ignores `connect`/`open`/`route`
  custom-scheme links; `isOidcCallbackPayloadForAdapter` enforces the adapter's
  scheme and redirect path (default `oauth/callback`), and
  `matchesPendingMobileAuthRedirect` matches any stored pending sign-in
  request's configured `redirectUri`.
- Store pending sign-in requests and mobile sessions through the native bridge
  store. Pending sign-in requests expire after ten minutes.
- Keep one session per (host origin, account): each session has its own
  credential-store slot, while the list of saved accounts (host, label, last
  use, which one is active) is non-secret and lives in normal persistence. The
  account subject comes from the ID token when its `iss` and `aud` match the
  sign-in. One account is active at a time; the shared shell shows the current
  host and account, switches between saved accounts, adds another host without
  signing out, and shows a connect link for another host instead of hiding it.
  A slot that names a different host or account than its row is discarded, so
  one host's token is never handed out for another. The pre-multi-account
  single session is migrated into the list on first load, so existing installs
  stay signed in.
- `MobileProductAdapter.requireHostIssuer`: for shells whose issuer tokens are
  credentials for the host's own API (Takosumi Mobile), sign-in starts only
  when the issuer is the host (same origin) or the issuer's own
  `/.well-known/takosumi` names the host as its API. A host that names another
  instance's issuer cannot obtain that instance's tokens through a genuine
  consent there.
- Sign out one account at a time: the controller revokes the host session
  (`mobileLogout`) or, for issuer-minted sessions, both tokens at the session
  issuer's own `revocation_endpoint` (RFC 7009), forgets that account, and
  continues with the most recently used remaining one. Token rotation from a
  refresh is saved to the account it belongs to and never brings back an
  account signed out meanwhile.
- Keep a product-local recent host list in normal persistent storage so
  mobile clients can reconnect to product hosts they have signed in to
  without retyping URLs, and let users remove one remembered host or clear the
  list from the shared shell.
- Let signed-in users copy the connected host URL through the shared shell when
  the native bridge exposes clipboard text writes.
- Refresh expired OIDC mobile sessions with rotated refresh tokens before
  product home APIs are called.
- Optionally gate restored mobile sessions behind biometric authentication when
  the native bridge reports biometric support. The session stays stored if the
  user cancels unlock, so the app can retry without forcing a new sign-in.
- Keep startup ownership separate from session restoration. A launch-input read
  failure after restoring a saved session leaves manual Retry operable without
  deleting that session. Stop invalidates old startup callbacks/read results;
  if a native registration returns its removal handle later, a newer start
  waits for that registration and confirmed removal before acquiring its own.
- Let product shells opt into remote push token registration by combining the
  native bridge's typed `registerPushNotifications` adapter with a
  product-owned host registration callback. Sign-in and session restore remain
  usable when the device or product host cannot register push.
- Keep remote push token refresh and foreground/tap notification events typed
  in the shared bridge. Token refresh is re-posted through the product
  registration callback, while tapped notifications with same-origin `path`,
  `route`, `url`, or `href` payloads are opened through the connected host.
- Keep route deep links pending across sign-in when the payload includes
  `host_url`, then open the requested host route after the mobile session is
  established.
- Screen route links and tapped-notification routes before they are opened
  (`assertSafeMobileRoutePath` / `isSafeMobileRoutePath`). Refused: a route URL
  that is not http(s); a path that would leave the host (`//host`, `/\host`);
  whitespace or control characters; more than 2,048 characters; and,
  **best effort**, parameters whose names say they carry a credential. Names
  are compared case-insensitively without punctuation against Takosumi's
  `CREDENTIAL_QUERY_NAMES` plus OAuth/SSO names (`code`, `id_token`,
  `oauth_verifier`, `ticket`, `setup_ticket`, …), the `X-Amz-*` / `X-Goog-*`
  families, and endings such as `…token`, `…secret`, `…password`,
  `…signature`, `…sessionid` (pagination `…pageToken` excepted). Query
  parameters split on `&` or `;`, `;name=value` path parameters, the fragment
  and a query inside it (`#/callback?code=…`) are all read; a plain anchor
  without `=` (`#code`, `#session`) is kept. Names are folded with NFKC
  (full-width letters become ASCII) and a name that is still not ASCII is
  refused, since lookalike letters could spell a credential; keys in trailing
  brackets are read too (`token[]`, `auth[token]`, `user[password]`). A credential under an innocuous
  name still passes, so hosts must not trust a value because the app opened it.
- `MobileProductAdapter.allowRouteCodeParameter`: accept `code` (for example
  `/join?code=…` invites). It is still refused when the path or a fragment
  route (`#/oauth/…`) contains `callback`, `oauth` or `authorize`. Without the flag, links with a `code` parameter do
  not open.
- A connect link for the host already in use (signed in or locked, and not
  while adding an account) just opens the app: no "another host" prompt and no
  discovery request. A connect link for another host is shown as discovered,
  and switching or signing in is the user's choice. Once the user signs in to
  (or switches to) that host, it is no longer offered as another host.
- `MobileProductAdapter.confirmRouteAccountSwitch`: a route link for another
  saved host no longer switches the active account by itself. The host is shown
  as discovered (with "switch to the saved account" in the shared shell), the
  route stays pending, and it opens once the user switches or signs in.
  Dismissing that prompt drops the pending route, and so does a host that
  cannot be reached or whose lookup is cut short by another connect, an
  account switch, "add account" or stop (nothing could be confirmed). Without the flag a route link
  for a saved host switches to it directly (Takosumi Mobile's behavior).
- A connect or route link still looks the host up (its discovery documents)
  so the user sees what it is, but the host enters the recent list only after
  a sign-in to it succeeds. The shared shell warns before sign-in when the host
  is neither a saved account nor a recent host (`isFirstTimeMobileHost`).
- Provide a small host API helper for registering product-neutral HTTP pushers
  through the current mobile session bearer token. It uses the host-advertised
  `notificationPushers` endpoint, falling back to
  `POST /api/notifications/pushers`, and sends `app_id`, opaque `pushkey`, and
  validated gateway data instead of inventing a mobile-only token endpoint.
- Prefer `NativeBridge.secureStore` for OIDC request/session material when a
  product shell provides one. Tauri's normal store plugin remains the
  device-persistent migration source; secure storage can be backed by a product-local
  Stronghold or platform keychain adapter.
- Provide first-run action metadata shared by product mobile shells.
- Define the native bridge contract for launch payloads, in-app browser handoff, persistent storage, QR scanning, local notifications, biometric auth, remote push, call intents, and plain-text clipboard writes.
- Provide a typed adapter helper that lets product shells pass Tauri plugin functions without making mobile-kit depend on Tauri packages directly.
- Provide a typed Tauri Stronghold secure-store helper that product shells can
  wire to `@tauri-apps/plugin-stronghold` without adding Tauri packages as kit
  dependencies.
- Provide typed Tauri Stronghold password-source helpers. Product shells can
  use a mobile keystore-backed source for Android Keystore / iOS Keychain and
  recognize a legacy Tauri Store-backed seed only as a migration source,
  without requiring a checked-in development password.
- Provide typed Tauri helper adapters for optional remote push registration
  sources, provider unregistration, and opener-backed call intents. These
  helpers normalize product-local plugin output into the shared native bridge
  contract; they do not make remote push or incoming-call support part of the
  mobile-kit runtime.
- Provide a product-agnostic `shareMobileUrl` helper that prefers Web Share,
  falls back to the native bridge's plain-text clipboard write seam, then to the
  browser clipboard when available.
- Provide a product-agnostic `copyMobileText` helper for shared shell actions
  that need native clipboard text writes without direct product code.
- Accept a typed Tauri OS platform adapter so product shells can keep
  mobile-only plugin capabilities such as QR scanning and biometric auth scoped
  to iOS / Android even when desktop Tauri scripts exist.
- Provide a typed adapter shape for product-local mobile-push plugins
  (`requestPermission()`, `getToken()`, optional `unregister()`, notification
  events, and registration-refresh events) without making a native package a
  mobile-kit dependency. The generic `token` field is an opaque
  cross-provider value; it can hold an APNs device token or an FCM Firebase
  Installation ID (FID).
- Provide a typed Tauri mobile product bridge factory that wires the common
  deep-link, opener, store, Stronghold, notification, clipboard, and QR scanner
  plugin shape while keeping product shells responsible for importing the
  actual Tauri plugin modules.
- Provide a default typed Tauri product bridge factory that also derives
  product-scoped storage names, builds the Stronghold password source from a
  product-local keystore service, verifies and removes the Store migration source, normalizes
  the optional mobile-push plugin shape, and supplies the opener-backed call
  fallback.
- Provide standard Tauri product storage / Stronghold naming derived from the
  product key so product shells do not hand-code per-app session and vault
  names.
- Provide a shared Solid mobile shell and shell CSS so product clients can keep
  connection, sign-in, home summary, and host shortcut UX nearly identical while
  passing product-specific copy and home render slots.
- Provide shared Solid preview section/list/card primitives so product clients
  can add compact native previews with the same shell class contract while
  keeping product-specific API calls and content rendering local.
- Provide shared Solid compose section/form/field/footer and segmented-control
  primitives so compact native capture flows share the same structure while
  product shells keep their API calls, validation choices, and copy local.
- Provide `defineMobileHostActions` so product shells declare host shortcuts
  through the same typed helper, with static paths validated as same-origin
  host routes instead of product-local ad hoc URL lists.
- Provide a shared Solid app bootstrap (`renderMobileClientApp`) so product
  entries stay mostly typed configuration while native bridge creation remains
  product-local.
- Provide small product-agnostic preview helpers for repeated mobile shell
  presentation behavior, such as timestamp formatting and appending/prepending
  paged preview items without duplicate ids or custom keys.
- Provide small product-agnostic text helpers for remaining-count display and
  submit eligibility so product shells do not hand-code raw trim/length guards.
- Provide a headless mobile client controller for URL/QR connect, host discovery, OIDC sign-in, session restore, home refresh, and sign-out.
- Provide a shared Tauri mobile doctor script used by product shells to validate config, capability permissions, app icons, plugin wiring, and native toolchain readiness.
- Provide a shared native-init wrapper that runs Tauri Android/iOS generation and
  immediately applies the selected product project's non-secret push wiring.
  Android Google Services is applied only when `google-services.json` exists, so
  ordinary debug builds can precede Firebase setup. Migration targets standard
  generated Gradle layouts; custom Google Services references or unknown
  `apply from` scripts are refused before mutation and need owner-managed wiring.
  Known generated `tauri.build.gradle(.kts)` scripts are inspected as well.
  Strict verification and release checks still require product-owned Firebase
  configuration; a debug build does not qualify push delivery.
  Provider files, signing, and device evidence remain product/operator-owned.
- Validate one release-evidence contract from both the strict evidence gate and
  the non-failing status reporter, so a status cannot report ready while signing,
  store upload, screenshots, or physical-device smoke evidence is absent.

Native implementations are intentionally product-local. Product apps replace the browser bridge with a Tauri/plugin-backed bridge without changing Takosumi host discovery or OIDC helpers. As of the current Tauri v2 official plugin surface we rely on `@tauri-apps/plugin-notification` for local notifications, not APNs/FCM remote push; remote push registration is therefore an optional typed adapter that a product shell backs with a platform-specific implementation. Call intents are also optional: the shared helper can use Tauri opener as a standard in-app-browser fallback, while true incoming-call UI remains product/native plugin work. The controller can pass a native provider registration identifier to a product-owned callback, unregister it on session teardown, and register the opaque value through the portable Notification Pusher contract; the host implementation remains product-owned. Secure token storage is also an optional typed adapter: products can use the kit's Tauri mobile product bridge / Stronghold helper or provide another platform keychain implementation as `NativeBridge.secureStore` without making this package depend on native plugin packages. The included Stronghold password helpers remove the checked-in static development password. Product shells can migrate a legacy product-scoped Tauri Store seed into native secure storage; the plaintext migration value is retained only until a later app start reads the same seed back from native storage, then it is deleted. Native store failure never silently falls back to plaintext. Biometric auth is treated as an unlock gate, not as secret derivation, because the Tauri biometric plugin authenticates the user but does not return password material.

The community `tauri-plugin-mobile-push@0.1.4` adapter is not a shipping
path: its locked Rust command surface does not provide a verified Android
token path, listener registration is incomplete, and its platform event
lifecycle is not sufficient for a shipping claim. The shared doctor rejects
it — a shell enabling remote push must vendor the product-owned
`src-tauri/plugins/mobile-push` plugin instead, and the doctor fails if it
finds the community JavaScript package or the `0.1.4` crates.io dependency.
Product shells must keep remote push feature-off until they provide that
product-owned native adapter, a delivery backend, a token lifecycle, and
physical-device evidence. The shared typed adapter is an integration seam, not
readiness evidence.

## Host Wire Conformance

Host discovery is a contract between a producer (the product worker that serves
`/.well-known/<product>`, `/.well-known/takosumi`, `/v1/capabilities`) and this
consumer. Both sides used to test only their own half, so two disagreements
shipped green: a worker that baked in a product token the shell never asks for
(every connect failed), and a host document with no `oidcClientId` whose
`issuer` pointed at a host that serves no OIDC discovery (every sign-in failed
before the first network call).

The wire surface is therefore one module — `src/contract/mobile-discovery.ts` —
holding the document types, the decoders, the requirements, and the fixtures:

- **Decoders are values.** `fetchWire(fetcher, url, decoder)` has no way to be
  told the response shape as a type argument, so a host document cannot be read
  without importing the contract that defines it. There is no `fetchJson<T>()`.
- **Requirements are data.** `MOBILE_SIGNIN_REQUIREMENTS` evaluates the whole
  document bundle, because the known defects are cross-document (the product
  key vs. the path it was served at; the product `issuer` vs. the capabilities'
  `identity.oidc_issuer`). `discoverHost` throws on `connect` blockers and
  carries `sign-in` blockers on `HostDiscovery.wireViolations`, so a shell
  reports which host document is wrong instead of a generic client error.
- **Fixtures are shared.** Consumer tests build host responses from
  `MOBILE_PRODUCT_WELL_KNOWN_FIXTURES` instead of hand-written literals, so a
  test cannot pin a shape the requirements reject.
- **Known defects are checked against a corpus.** The kit ships the
  `MobileWireDefectCase` shape and `checkMobileWireDefectCorpus`; the corpus
  itself lives in the suites that record real producer output, because the kit
  knows no product nouns and cannot ship product-named documents. This repo's
  `tests/src/wire_conformance_test.ts` keeps the two known cases, so the
  checks stay proven rather than merely present.

A producer repo runs the same comparison against its own served output:

```ts
import {
  assertMobileHostWire,
  fetchOptionalWire,
  fetchWire,
  HOST_CAPABILITIES_DECODER,
  HOST_CAPABILITIES_PATH,
  MOBILE_PRODUCT_WELL_KNOWN_DECODER,
  mobileProductWellKnownPath,
  TAKOSUMI_WELL_KNOWN_DECODER,
  TAKOSUMI_WELL_KNOWN_PATH,
} from "@takosjp/mobile-kit";

// productKey is the token this host bakes into its own well-known document.
const hostUrl = "https://host.example";
assertMobileHostWire({
  hostUrl,
  expectedProduct: productKey,
  productWellKnown: await fetchWire(
    fetch,
    `${hostUrl}${mobileProductWellKnownPath(productKey)}`,
    MOBILE_PRODUCT_WELL_KNOWN_DECODER,
  ),
  takosumiWellKnown: await fetchOptionalWire(
    fetch,
    `${hostUrl}${TAKOSUMI_WELL_KNOWN_PATH}`,
    TAKOSUMI_WELL_KNOWN_DECODER,
  ),
  capabilities: await fetchOptionalWire(
    fetch,
    `${hostUrl}${HOST_CAPABILITIES_PATH}`,
    HOST_CAPABILITIES_DECODER,
  ),
});
```

This module is the vendored mirror of the discovery half of the wire contract
owned by `takosumi-contract`. No ecosystem-level gate currently verifies that
the mirror only narrows the owning contract — that check is a known gap, so
the mirror and the owner can drift silently. Until such a gate exists, change
the owning wire surface first, then update the mirror and its fixtures
together, and keep this repo's conformance tests green as the only automated
proof that the shared requirements still hold.

## Checks

```sh
bun run check
bun run test
```

Product shells call the shared doctor from their own mobile package directory:

```sh
bun ../mobile-kit/scripts/check-tauri-mobile.mjs \
  --product notes-app \
  --scheme notesapp \
  --product-name Notes \
  --dev-port 1420
```

Plugin capability coverage uses the runtime dependency tables in `Cargo.toml`.
Declarations for the same plugin are combined before checking permissions, so a
plugin declared separately for desktop and mobile is not mistaken for a
mobile-only plugin. Build/dev dependencies do not justify runtime permissions;
a truly mobile-only plugin is still rejected in the desktop capability.
This static check supports `target_os` predicates for Android, iOS, Linux,
macOS and Windows, `any(...)` lists of those predicates, and `not(...)` around
one predicate or such a list. Other target expressions fail explicitly rather
than being guessed. TOML comments, dependency tables and package aliases are
parsed using the installed Bun. Parser errors fail the check, but syntax
acceptance depends on that Bun version; this is not a complete Cargo manifest
validator. It does not resolve Cargo workspaces/features or qualify native
registration and execution.

To have the doctor verify the product-owned remote-push plugin wiring, add:

```sh
  --remote-push-plugin mobile-push
```

The Android dev script may be `bunx tauri android dev`: Tauri's `--host`
is optional. The doctor recognizes this direct command with an optional
literal device name, `--open`/`-o`, `--force-ip-prompt`, and `--host` (with
an optional literal address, also `--host=ADDRESS`). Other CLI options can
be forwarded when invoking the package script. Shell wrappers, substitutions,
comments and commands that merely mention `--host` are not accepted.
Literal wildcard device addresses (`0.0.0.0`/`::`/`[::]`) are rejected;
the doctor does not resolve DNS or validate network reachability. Vite's separate
`TAURI_DEV_HOST` and host/HMR wiring and all native/release checks still apply;
this static contract does not prove device selection or LAN reachability.

The doctor then checks the product-owned plugin's capability, Rust
registration, and native sources, and fails if the community
`tauri-plugin-mobile-push` package is present instead. Passing those static
checks is still not a GA claim. A shipping product should use its
release-status and evidence gates to require the delivery backend,
provider-error cleanup, token replacement, and physical-device evidence.

Each product shell runs the same gates from its own package directory.
`bun run mobile:native-release-check` is the native release-readiness gate:
it checks toolchain and generated-project wiring and turns warnings into
failures. `bun run mobile:release-evidence-check` verifies product release
evidence for signed artifacts, store upload references, store screenshots,
device smoke, native security, mobile OIDC integration, and remote push.
`bun run mobile:release-status` reports implementation, environment,
operator, and evidence blocker categories without failing, which is useful
while the apps are not yet store-ready. `bun run release:check` runs the
full release gate. Keep these gates separate so day-to-day mobile shell work
can stay green before store/team-specific native projects, SDKs, and release
evidence are available.

Each product can additionally expose a repository-only release gate by running
the status reporter with `--skip-toolchain-probe --fail-on-repo-blockers`. That
gate fails source/configuration defects while continuing to list generated
project, SDK, provider, signing, store, and physical-device blockers under their
actual owners.
