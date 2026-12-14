import {
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  type JSX,
} from "solid-js";
import {
  createMobileClientController,
  type MobileClientCopy,
  type MobilePushNotificationCallbackInput,
  type MobilePushRegistrationCallbackInput,
  type MobileClientState,
} from "./client.ts";
import { resolvePushNotificationPath } from "./push-navigation.ts";
import type {
  HostDiscovery,
  MobileAccountSummary,
  MobileCustomSignIn,
  MobileKnownHost,
  MobileProductAdapter,
  MobileRetiredAccountScope,
  MobileSession,
  MobileSessionUnlockOptions,
  NativeBridge,
} from "./types.ts";
import { normalizeHostCenterInstallUrl, normalizeHostUrl } from "./url.ts";
import { isFirstTimeMobileHost } from "./known-hosts.ts";
import {
  createMobileHostRouteUrl,
  openMobileHostRoute,
  type MobileHostRouteHandoff,
} from "./url.ts";
import { mobileErrorMessage } from "./error.ts";
import { copyMobileText } from "./shell.ts";
import { createStartupRetry } from "./startup-retry.ts";
import type {
  MobileShellHostAction,
  MobileShellHostActionContext,
} from "./host-actions.ts";
export {
  defineMobileHostActions,
  type MobileShellHostAction,
  type MobileShellHostActionContext,
  type MobileShellNativeIntent,
} from "./host-actions.ts";

export interface MobileShellMetric<Home> {
  readonly label: string;
  readonly value: (home: Home | undefined) => number | undefined;
}

export interface MobileShellHomeExtraContext<Home> {
  readonly home: Home | undefined;
  readonly session: MobileSession;
  readonly refreshHome: () => Promise<void>;
  readonly recoverHomeSession: (session: MobileSession) => Promise<void>;
  readonly openHostRoute: (path: string) => Promise<void>;
  readonly openExternalUrl: (url: string) => Promise<void>;
  readonly writeClipboardText?: NativeBridge["writeClipboardText"];
}

export interface MobileShellCopy<Home> {
  readonly eyebrow?: string;
  readonly summary: string;
  readonly connectLabel: string;
  readonly onboardingTitle?: string;
  /**
   * Product logo asset. Preferred over `brandMark`: it lets a shell show the
   * same mark its web app ships instead of a letter in a generic blob.
   */
  readonly brandLogoUrl?: string;
  /** Fallback glyph drawn in the shell blob when no logo asset is supplied. */
  readonly brandMark?: string;
  /** Logo asset for the Host Center choice, in place of an initial letter. */
  readonly hostCenterIconUrl?: string;
  readonly takosumiActionLabel?: string;
  readonly takosumiActionDescription?: string;
  readonly manualActionLabel?: string;
  readonly manualActionDescription?: string;
  readonly manualBackLabel?: string;
  /** Lead sentence under the manual connect step header. */
  readonly manualStepLead?: string;
  readonly qrActionLabel?: string;
  readonly knownHostsLabel?: string;
  readonly knownHostsClearLabel?: string;
  readonly knownHostForgetLabel?: (host: MobileKnownHost) => string;
  readonly discoveredHeading: string;
  readonly oidcSignInLabel?: string;
  readonly discoveryDetailsLabel?: string;
  readonly connectRetryLabel?: string;
  readonly connectRetryStatus?: string;
  readonly homeFallbackTitle: string;
  readonly lockedSessionTitle?: string;
  readonly unlockSessionLabel?: string;
  readonly refreshLabel: string;
  readonly copyHostUrlLabel?: string;
  readonly copyHostUrlSuccessStatus?: string;
  readonly copyHostUrlFailedStatus?: string;
  /**
   * Generic startup failure shown when the controller's initial start
   * rejects — never the raw storage or bridge exception text.
   */
  readonly startupFailedStatus?: string;
  /** Label for the explicit startup retry next to startupFailedStatus. */
  readonly startupRetryLabel?: string;
  readonly homeTitle: (home: Home | undefined) => string | undefined;
  readonly metricsLabel: string;
  readonly shortcutsLabel: string;
  /** Account switcher and saved-account copy (Japanese defaults). */
  readonly accountsLabel?: string;
  readonly savedAccountsLabel?: string;
  readonly addAccountLabel?: string;
  readonly cancelAddAccountLabel?: string;
  readonly activeAccountLabel?: string;
  readonly signOutAccountLabel?: string;
  readonly switchToSavedAccountLabel?: string;
  readonly discoveredWhileSignedInHeading?: string;
  /** Shown with a discovered host this device has never signed in to. */
  readonly firstTimeHostWarning?: string;
  readonly signInToAddLabel?: string;
  readonly dismissDiscoveryLabel?: string;
  /** Shown instead of the sign-in button when the host advertises no mobile client. */
  readonly signInUnavailableMessage?: string;
  readonly signInUnavailableHelpUrl?: string;
  readonly signInUnavailableHelpLabel?: string;
  /** Shown on a discovered host whose connect handoff matched our one-time nonce. */
  readonly roundtripVerifiedBanner?: string;
  /** Compact disclosure toggle for choosing a self-hosted Takosumi origin. */
  readonly customHostCenterToggleLabel?: string;
  readonly customHostCenterPlaceholder?: string;
  readonly customHostCenterApplyLabel?: string;
  readonly customHostCenterInvalidMessage?: string;
  /** Label for returning from a discovered host back to host selection. */
  readonly changeHostLabel?: string;
  /** Sign-out button label on active and locked screens. */
  readonly signOutLabel?: string;
  /** Password sign-in field and submit button labels. */
  readonly passwordLabel?: string;
  readonly passwordSignInLabel?: string;
  /** Notice shown when a connect payload carries an unverified setup_ticket. */
  readonly setupReferenceNotice?: string;
  /** Optional controller status copy overrides forwarded to createMobileClientController. */
  readonly clientCopy?: MobileClientCopy;
}

export interface MobileClientShellProps<Home> {
  readonly adapter: MobileProductAdapter;
  readonly nativeBridge: NativeBridge;
  readonly allowedConnectCallbackOrigins?: readonly string[];
  readonly loadHome: (session: MobileSession) => Promise<Home>;
  readonly registerPush?: (
    input: MobilePushRegistrationCallbackInput,
  ) => Promise<void>;
  readonly unregisterPush?: (
    input: MobilePushRegistrationCallbackInput,
  ) => Promise<void>;
  readonly handlePushNotification?: (
    input: MobilePushNotificationCallbackInput,
  ) => Promise<boolean | void> | boolean | void;
  readonly openHostRoute?: MobileHostRouteHandoff;
  readonly sessionUnlock?: MobileSessionUnlockOptions;
  readonly homeLabel: string;
  readonly copy: MobileShellCopy<Home>;
  readonly metrics: readonly MobileShellMetric<Home>[];
  readonly hostActions: readonly MobileShellHostAction<Home>[];
  readonly renderHomeExtra?: (
    context: MobileShellHomeExtraContext<Home>,
  ) => JSX.Element;
  /** Keep the home extension mounted as its reactive context changes. */
  readonly reactiveHomeExtra?: boolean;
  /** A product sign-in for the hosts it claims; see {@link MobileCustomSignIn}. */
  readonly customSignIn?: MobileCustomSignIn;
  /**
   * See {@link CreateMobileClientControllerOptions.onAccountScopeRetired}:
   * fired once per saved-account scope actually removed, never for transient
   * teardown; a cleanup failure is reported through the status stream.
   */
  readonly onAccountScopeRetired?: (
    scope: MobileRetiredAccountScope,
  ) => Promise<void> | void;
}

export function MobileClientShell<Home>(props: MobileClientShellProps<Home>) {
  const controller = createMobileClientController<Home>({
    adapter: props.adapter,
    nativeBridge: props.nativeBridge,
    allowedConnectCallbackOrigins: props.allowedConnectCallbackOrigins,
    loadHome: props.loadHome,
    registerPush: props.registerPush,
    unregisterPush: props.unregisterPush,
    handlePushNotification: async (input) => {
      const consumed = await props.handlePushNotification?.(input);
      if (consumed) return;
      if (input.kind !== "tapped") return;
      const routePath = resolvePushNotificationPath(input, {
        allowCodeParameter: props.adapter.allowRouteCodeParameter,
      });
      if (routePath && props.openHostRoute) {
        await openMobileHostRoute(
          props.openHostRoute,
          input.session,
          routePath,
        );
      }
    },
    openHostRoute: props.openHostRoute,
    sessionUnlock: props.sessionUnlock,
    homeLabel: props.homeLabel,
    copy: {
      ...(props.copy.startupFailedStatus
        ? { startupFailedStatus: props.copy.startupFailedStatus }
        : {}),
      ...(props.copy.unlockSessionLabel
        ? { unlockSessionLabel: props.copy.unlockSessionLabel }
        : {}),
      ...(props.copy.knownHostsLabel
        ? { knownHostsLabel: props.copy.knownHostsLabel }
        : {}),
      ...(props.copy.roundtripVerifiedBanner
        ? { roundtripVerifiedStatus: props.copy.roundtripVerifiedBanner }
        : {}),
      ...props.copy.clientCopy,
    },
    customSignIn: props.customSignIn,
    onAccountScopeRetired: props.onAccountScopeRetired,
  });
  const [state, setState] = createSignal<MobileClientState<Home>>(
    controller.getState(),
  );
  const [hostCopyStatus, setHostCopyStatus] = createSignal<
    string | undefined
  >();
  const [password, setPassword] = createSignal("");
  const discoveryHost = createMemo(() => state().discovery?.hostUrl);
  createEffect(
    on(discoveryHost, () => setPassword(""), { defer: true }),
  );
  const [accountsOpen, setAccountsOpen] = createSignal(false);
  const [openingHostCenter, setOpeningHostCenter] = createSignal(false);
  const [customHostCenterError, setCustomHostCenterError] = createSignal<
    string | undefined
  >();
  const [hostCenterError, setHostCenterError] = createSignal<
    string | undefined
  >();
  const [setupMode, setSetupMode] = createSignal<"choices" | "manual">(
    "choices",
  );
  // Drives which way a step slides in, so going deeper and coming back read as
  // opposite moves instead of the same fade.
  const [stepDirection, setStepDirection] = createSignal<"forward" | "back">(
    "forward",
  );
  let inputRef: HTMLInputElement | undefined;
  let unsubscribe: (() => void) | undefined;
  // The initial start can reject (storage, bridge read) — keep the
  // rejection off the unhandled-promise path, show a generic failure, and
  // offer one explicit manual retry; the controller's own custody refuses
  // before it could hold two live registrations.
  const startupRetry = createStartupRetry(() => controller.start());

  onMount(() => {
    unsubscribe = controller.subscribe(setState);
    void startupRetry.attempt();
  });

  onCleanup(() => {
    startupRetry.dispose();
    unsubscribe?.();
    try {
      controller.stop();
    } catch (error) {
      // A stop that could not confirm its listener cleanup keeps custody
      // inside the controller; surface it without rendering raw errors.
      console.error("mobile client stop failed", error);
    }
  });

  function openManualStep() {
    setStepDirection("forward");
    setSetupMode("manual");
    queueMicrotask(() => inputRef?.focus());
  }

  function closeManualStep() {
    setStepDirection("back");
    setSetupMode("choices");
  }

  async function selectAction(
    actionId: (typeof controller.actions)[number]["id"],
  ) {
    if (actionId === "host") {
      if (openingHostCenter()) return;
      setOpeningHostCenter(true);
      setCustomHostCenterError(undefined);
      setHostCenterError(undefined);
      try {
        await controller.openHostCenter({ hostCenterOrigin: "" });
      } catch (error) {
        setHostCenterError(
          mobileErrorMessage(error, "Takosumi を開けませんでした。"),
        );
      } finally {
        setOpeningHostCenter(false);
      }
      return;
    }
    try {
      const result = await controller.selectAction(actionId);
      if (result.focusInput) inputRef?.focus();
    } catch (error) {
      setHostCenterError(
        mobileErrorMessage(error, "操作を完了できませんでした。"),
      );
    }
  }

  async function openCustomHostCenter() {
    if (openingHostCenter()) return;
    const customOrigin = state().hostCenterOriginOverride.trim();
    if (!customOrigin) {
      setCustomHostCenterError(
        props.copy.customHostCenterInvalidMessage ??
          "https:// から始まる Takosumi のURLを入力してください。",
      );
      return;
    }
    try {
      normalizeHostCenterInstallUrl(customOrigin);
    } catch {
      setCustomHostCenterError(
        props.copy.customHostCenterInvalidMessage ??
          "https:// から始まる Takosumi のURLを入力してください。",
      );
      return;
    }
    setOpeningHostCenter(true);
    setCustomHostCenterError(undefined);
    try {
      await controller.openHostCenter({ hostCenterOrigin: customOrigin });
    } catch (error) {
      setCustomHostCenterError(
        mobileErrorMessage(error, "Takosumi を開けませんでした。"),
      );
    } finally {
      setOpeningHostCenter(false);
    }
  }

  async function startSignIn() {
    const result = await controller.startSignIn();
    if (result.focusInput) inputRef?.focus();
  }

  async function signInWithPassword() {
    const value = password();
    try {
      await controller.signInWithPassword(value);
    } finally {
      // Do not retain the host password in the WebView after an attempt.
      setPassword("");
    }
  }

  async function connectKnownHost(hostUrl: string) {
    await controller.connectKnownHost(hostUrl);
  }

  async function forgetKnownHost(hostUrl: string) {
    await controller.forgetKnownHost(hostUrl);
  }

  async function clearKnownHosts() {
    await controller.clearKnownHosts();
  }

  async function openHostAction(
    session: MobileSession,
    action: MobileShellHostAction<Home>,
  ) {
    const routePath = resolveHostActionPath(action, {
      session,
      home: state().home,
    });
    if (!routePath) return;
    if (action.nativeIntent === "call" && props.nativeBridge.requestCall) {
      await props.nativeBridge.requestCall({
        roomUrl: createMobileHostRouteUrl(session, routePath),
        title: action.label,
      });
      return;
    }
    await openMobileHostRoute(props.openHostRoute, session, routePath);
  }

  async function copyHostUrl(session: MobileSession) {
    try {
      await copyMobileText({
        text: session.hostUrl,
        label: `${props.adapter.appName} host URL`,
        writeClipboardText: props.nativeBridge.writeClipboardText,
      });
      setHostCopyStatus(
        props.copy.copyHostUrlSuccessStatus ?? "Host URL copied.",
      );
    } catch (error) {
      setHostCopyStatus(
        mobileErrorMessage(
          error,
          props.copy.copyHostUrlFailedStatus ?? "Host URL copy failed.",
        ),
      );
    }
  }

  const homeTitle = () =>
    props.copy.homeTitle(state().home) ?? props.copy.homeFallbackTitle;
  // A host the product's own sign-in claims needs no mobile OIDC client id.
  const customSignInHandles = (discovery: HostDiscovery) =>
    props.customSignIn?.handles(discovery) === true;
  const mobileClientMissing = (discovery: HostDiscovery) =>
    !customSignInHandles(discovery) &&
    (discovery.wireViolations ?? []).some(
      (violation) =>
        violation.requirement === "oidc-host-advertises-a-mobile-client-id",
    );
  function FirstTimeHostWarning(warning: { readonly hostUrl: string }) {
    return (
      <Show when={isFirstTimeMobileHost(state(), warning.hostUrl)}>
        <p class="status first-time-host" role="note">
          {props.copy.firstTimeHostWarning ??
            "初めての接続先です。URLが正しく信頼できる接続先か確かめてから、サインインしてください。"}
        </p>
      </Show>
    );
  }
  function DiscoveryDetails(details: { discovery: HostDiscovery; compact?: boolean }) {
    return (
      <dl>
        <Show when={!details.compact}>
          <div>
            <dt>Host</dt>
            <dd>{details.discovery.hostUrl}</dd>
          </div>
        </Show>
        <div>
          <dt>Product</dt>
          <dd>{details.discovery.detectedProduct ?? props.adapter.product}</dd>
        </div>
        <Show when={!details.compact && state().connectPayload?.setupTicket}>
          <div>
            <dt>Setup reference</dt>
            <dd>
              <span class="handoff-pill">
                {props.copy.setupReferenceNotice ??
                  "未確認のセットアップ参照を受信しました。"}
              </span>
            </dd>
          </div>
        </Show>
        <Show when={details.discovery.oidcIssuer}>
          {(issuer) => (
            <div>
              <dt>OIDC issuer</dt>
              <dd>{issuer()}</dd>
            </div>
          )}
        </Show>
      </dl>
    );
  }

  function renderHomeExtra(current: () => MobileSession) {
    const context: MobileShellHomeExtraContext<Home> = {
      get home() { return state().home; },
      get session() { return current(); },
      refreshHome: () => controller.refreshHome(current()),
      recoverHomeSession: (session) => controller.recoverHomeSession(session),
      openHostRoute: (path) =>
        openMobileHostRoute(props.openHostRoute, current(), path),
      openExternalUrl: (url) => props.nativeBridge.openExternalUrl(url),
      writeClipboardText: props.nativeBridge.writeClipboardText,
    };
    return props.renderHomeExtra?.(props.reactiveHomeExtra ? context : { ...context });
  }

  const showSetup = () =>
    (!state().session || state().addingAccount) && !state().lockedSession;
  const savedAccountForHost = (hostUrl: string | undefined) => {
    if (!hostUrl) return undefined;
    let normalized: string;
    try {
      normalized = normalizeHostUrl(hostUrl);
    } catch {
      return undefined;
    }
    return state().accounts.find((account) => account.hostUrl === normalized);
  };
  function DiscoveryAuthControls(authProps: {
    readonly discovery: HostDiscovery;
    readonly oidcLabel: string;
    readonly passwordInputId: string;
  }) {
    onCleanup(() => setPassword(""));
    const supportsOidc = () =>
      customSignInHandles(authProps.discovery) ||
      ((authProps.discovery.authMethods?.oidc ??
        Boolean(authProps.discovery.oidcIssuer)) &&
        !mobileClientMissing(authProps.discovery));
    return (
      <>
        <Show when={supportsOidc()}>
          <button
            type="button"
            class="primary"
            disabled={state().signInLoading}
            onClick={() => void startSignIn()}
          >
            {authProps.oidcLabel}
          </button>
        </Show>
        <Show when={mobileClientMissing(authProps.discovery)}>
          <p class="status sign-in-unavailable" role="note">
            {props.copy.signInUnavailableMessage ??
              "この接続先はモバイルアプリのサインインを有効にしていません。運用者に確認してください。"}
          </p>
          <Show when={props.copy.signInUnavailableHelpUrl}>
            {(helpUrl) => (
              <button
                type="button"
                class="text-button"
                onClick={() =>
                  void props.nativeBridge.openExternalUrl(helpUrl())
                }
              >
                {props.copy.signInUnavailableHelpLabel ?? "運用者向けの手順"}
              </button>
            )}
          </Show>
        </Show>
        <Show when={authProps.discovery.authMethods?.password}>
          <form
            class="password-sign-in"
            onSubmit={(event) => {
              event.preventDefault();
              void signInWithPassword();
            }}
          >
            <label for={authProps.passwordInputId}>
              {props.copy.passwordLabel ?? "パスワード"}
            </label>
            <input
              id={authProps.passwordInputId}
              type="password"
              autocomplete="current-password"
              value={password()}
              onInput={(event) => setPassword(event.currentTarget.value)}
            />
            <button
              type="submit"
              class="secondary"
              disabled={state().signInLoading}
            >
              {props.copy.passwordSignInLabel ?? "パスワードでサインイン"}
            </button>
          </form>
        </Show>
      </>
    );
  }

  async function switchAccount(accountId: string) {
    setAccountsOpen(false);
    setPassword("");
    try {
      await controller.switchAccount(accountId);
    } catch {
      // Failure status is published by the controller.
    }
  }
  async function signOut() {
    try {
      await controller.signOut();
    } catch {
      // Failure status is published by the controller.
    }
  }
  async function signOutAccount(accountId: string) {
    try {
      await controller.signOutAccount(accountId);
    } catch {
      // Failure status is published by the controller.
    }
  }
  function addAccount() {
    setAccountsOpen(false);
    setSetupMode("choices");
    controller.addAccount();
  }
  const hostCenterAction = () =>
    controller.actions.find((action) => action.id === "host");
  const qrAction = () =>
    controller.actions.find((action) => action.id === "qr");
  const availableHostActions = () =>
    props.hostActions.filter(
      (action) =>
        Boolean(props.openHostRoute) ||
        (action.nativeIntent === "call" &&
          Boolean(props.nativeBridge.requestCall)),
    );

  return (
    <main
      class="app-shell"
      data-product={props.adapter.product}
      style={{ "--accent": props.adapter.accentColor }}
    >
      <Show when={startupRetry.failed()}>
        <section class="startup-failure" role="alert">
          <p class="status">
            {props.copy.startupFailedStatus ?? "起動に失敗しました。"}
          </p>
          <button
            type="button"
            class="primary"
            disabled={startupRetry.starting()}
            onClick={() => void startupRetry.attempt()}
          >
            {props.copy.startupRetryLabel ?? "再試行"}
          </button>
        </section>
      </Show>
      <Show when={showSetup() && !state().discovery}>
        <section class="mobile-onboarding" data-step={setupMode()}>
          <Show when={state().addingAccount}>
            <button
              type="button"
              class="text-button add-account-cancel"
              onClick={() => controller.cancelAddAccount()}
            >
              {props.copy.cancelAddAccountLabel ?? "キャンセル"}
            </button>
          </Show>
          <Show when={setupMode() === "choices"}>
            <div class="onboarding-step" data-direction={stepDirection()}>
              <Show
                when={props.copy.brandLogoUrl}
                fallback={
                  <div class="onboarding-brand" aria-hidden="true">
                    <span>
                      {props.copy.brandMark ??
                        props.adapter.appName.slice(0, 1)}
                    </span>
                  </div>
                }
              >
                {(logoUrl) => (
                  <img
                    class="onboarding-brand-logo"
                    src={logoUrl()}
                    alt=""
                    aria-hidden="true"
                  />
                )}
              </Show>
              <div class="onboarding-copy">
                <p class="eyebrow">{props.copy.eyebrow ?? "Mobile client"}</p>
                <h1>{props.adapter.appName}</h1>
                <h2>{props.copy.onboardingTitle ?? "つながる場所を選ぼう"}</h2>
                <p class="summary">{props.copy.summary}</p>
              </div>
              <section class="setup-choices" aria-label="接続方法">
              <Show when={hostCenterAction()}>
                {(action) => (
                  <button
                    type="button"
                    class="setup-choice setup-choice-primary"
                    disabled={openingHostCenter()}
                    onClick={() => void selectAction(action().id)}
                  >
                    <Show
                      when={props.copy.hostCenterIconUrl}
                      fallback={
                        <span class="setup-choice-icon">
                          {(props.adapter.hostCenterLabel ?? "Takosumi").slice(
                            0,
                            1,
                          )}
                        </span>
                      }
                    >
                      {(iconUrl) => (
                        <img
                          class="setup-choice-icon setup-choice-icon-logo"
                          src={iconUrl()}
                          alt=""
                        />
                      )}
                    </Show>
                    <span class="setup-choice-copy">
                      <strong>
                        {props.copy.takosumiActionLabel ?? "Takosumiで始める"}
                      </strong>
                      <small>
                        {props.copy.takosumiActionDescription ??
                          "Takosumiで用意したサーバーに接続します"}
                      </small>
                    </span>
                    <span class="setup-choice-arrow">›</span>
                  </button>
                )}
              </Show>
              <button
                type="button"
                class="setup-choice"
                onClick={() => openManualStep()}
              >
                <span class="setup-choice-icon setup-choice-icon-manual">
                  ⌁
                </span>
                <span class="setup-choice-copy">
                  <strong>
                    {props.copy.manualActionLabel ?? "サーバーを自分で入力"}
                  </strong>
                  <small>
                    {props.copy.manualActionDescription ??
                      "CloudflareやセルフホストのURLを使います"}
                  </small>
                </span>
                <span class="setup-choice-arrow">›</span>
              </button>
              </section>
              <Show when={hostCenterError()}>
                {(message) => (
                  <p class="status host-center-custom-error" role="alert">
                    {message()}
                  </p>
                )}
              </Show>
              <Show when={!startupRetry.failed() && state().status}>
                {(status) => (
                  <p class="status" role="status" aria-live="polite">
                    {status()}
                  </p>
                )}
              </Show>
              <Show when={hostCenterAction()}>
                <details class="host-center-custom">
                  <summary>
                    {props.copy.customHostCenterToggleLabel ??
                      "別の Takosumi を使う"}
                  </summary>
                  <form
                    class="host-center-custom-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void openCustomHostCenter();
                    }}
                  >
                    <label for="host-center-origin-input">
                      {props.copy.customHostCenterToggleLabel ??
                        "別の Takosumi を使う"}
                    </label>
                    <input
                      id="host-center-origin-input"
                      name="host-center-origin"
                      inputMode="url"
                      autocapitalize="none"
                      autocomplete="url"
                      value={state().hostCenterOriginOverride}
                      placeholder={
                        props.copy.customHostCenterPlaceholder ??
                        "https://takosumi.example.com"
                      }
                      onInput={(event) => {
                        setCustomHostCenterError(undefined);
                        controller.setHostCenterOriginOverride(
                          event.currentTarget.value,
                        );
                      }}
                    />
                    <Show when={customHostCenterError()}>
                      {(message) => (
                        <p class="status host-center-custom-error" role="alert">
                          {message()}
                        </p>
                      )}
                    </Show>
                    <button
                      type="submit"
                      class="secondary"
                      disabled={openingHostCenter()}
                    >
                      {props.copy.customHostCenterApplyLabel ??
                        "この Takosumi で始める"}
                    </button>
                  </form>
                </details>
              </Show>
            </div>
          </Show>

          <Show when={setupMode() === "manual"}>
            <div class="onboarding-step" data-direction={stepDirection()}>
              <header class="step-header">
                <button
                  type="button"
                  class="step-back"
                  aria-label={props.copy.manualBackLabel ?? "接続方法に戻る"}
                  onClick={() => closeManualStep()}
                >
                  <span aria-hidden="true">‹</span>
                </button>
                <h1>
                  {props.copy.manualActionLabel ?? "サーバーを自分で入力"}
                </h1>
              </header>
              <form
                class="connect-panel manual-connect-panel"
                onSubmit={(event) => {
                  event.preventDefault();
                  void controller.connect();
                }}
              >
                <p class="step-lead">
                  {props.copy.manualStepLead ??
                    "接続先のURLを入力してください。"}
                </p>
                <label for="connect-input">{props.copy.connectLabel}</label>
                <div class="connect-input-row">
                  <input
                    id="connect-input"
                    name="mobile-connect"
                    ref={inputRef}
                    inputMode="url"
                    autocapitalize="none"
                    autocomplete="url"
                    value={state().connectInput}
                    placeholder={props.adapter.urlPlaceholder}
                    onInput={(event) =>
                      controller.setConnectInput(event.currentTarget.value)
                    }
                  />
                  <Show
                    when={Boolean(
                      qrAction() && props.nativeBridge.scanConnectionPayload,
                    )}
                  >
                    <button
                      type="button"
                      class="scan-button"
                      aria-label={props.copy.qrActionLabel ?? "QRを読み取る"}
                      onClick={() => void selectAction("qr")}
                    >
                      <QrGlyph />
                    </button>
                  </Show>
                </div>
                <button type="submit" class="primary connect-submit">
                  {props.adapter.primaryActionLabel}
                </button>
                <p class="status" aria-live="polite">
                  {startupRetry.failed() ? "" : state().status}
                </p>
              </form>
            </div>
          </Show>
        </section>
      </Show>

      <Show
        when={
          !state().session &&
          !state().lockedSession &&
          !state().addingAccount &&
          state().accounts.length > 0
        }
      >
        <section
          class="known-hosts saved-accounts"
          aria-label={props.copy.savedAccountsLabel ?? "保存したアカウント"}
        >
          <div class="known-hosts-header">
            <h2>{props.copy.savedAccountsLabel ?? "保存したアカウント"}</h2>
          </div>
          <AccountRows
            accounts={state().accounts}
            onSelect={(id) => void switchAccount(id)}
          />
        </section>
      </Show>

      <Show when={showSetup() && state().knownHosts.length > 0}>
        <section
          class="known-hosts"
          aria-label={props.copy.knownHostsLabel ?? "Recent hosts"}
        >
          <div class="known-hosts-header">
            <h2>{props.copy.knownHostsLabel ?? "Recent hosts"}</h2>
            <button
              type="button"
              class="text-button"
              onClick={() => void clearKnownHosts()}
            >
              {props.copy.knownHostsClearLabel ?? "Clear"}
            </button>
          </div>
          <div class="known-host-list">
            <For each={state().knownHosts}>
              {(host) => (
                <div class="known-host-row">
                  <button
                    type="button"
                    class="known-host"
                    onClick={() => void connectKnownHost(host.hostUrl)}
                  >
                    <span>{host.label ?? host.hostUrl}</span>
                    <small>{formatKnownHostDate(host.lastSeenAt)}</small>
                  </button>
                  <button
                    type="button"
                    class="known-host-remove"
                    aria-label={
                      props.copy.knownHostForgetLabel?.(host) ??
                      `Remove ${host.label ?? host.hostUrl}`
                    }
                    onClick={() => void forgetKnownHost(host.hostUrl)}
                  >
                    Remove
                  </button>
                </div>
              )}
            </For>
          </div>
        </section>
      </Show>

      <Show
        when={
          (!showSetup() || setupMode() === "choices") &&
          !state().lockedSession &&
          !startupRetry.failed() &&
          !state().discovery &&
          (state().connectionRetryHost || state().connectionError)
        }
      >
        <section class="result-panel">
          <p
            class="status"
            role={state().connectionRetryHost ? "status" : "alert"}
          >
            {state().connectionRetryHost
              ? (props.copy.connectRetryStatus ?? "接続できませんでした。")
              : state().connectionError}
          </p>
          <Show when={state().connectionRetryHost}>
            {(host) => (
              <button
                type="button"
                class="secondary"
                onClick={() => void connectKnownHost(host())}
              >
                {props.copy.connectRetryLabel ?? "再試行"}
              </button>
            )}
          </Show>
        </section>
      </Show>

      <Show when={showSetup() ? state().discovery : undefined}>
        {(current) => (
          <section class="result-panel">
            <h2>{props.copy.discoveredHeading}</h2>
            <Show when={state().roundtripVerified}>
              <p class="handoff-pill roundtrip-verified" role="status">
                {props.copy.roundtripVerifiedBanner ??
                  "Takosumi から接続先を受け取りました"}
              </p>
            </Show>
            <FirstTimeHostWarning hostUrl={current().hostUrl} />
            <Show when={props.copy.discoveryDetailsLabel}>
              <p>{current().hostUrl}</p>
              <Show when={state().connectPayload?.setupTicket}>
                <p class="handoff-pill">
                  {props.copy.setupReferenceNotice ??
                    "未確認のセットアップ参照を受信しました。"}
                </p>
              </Show>
            </Show>
            <Show
              when={props.copy.discoveryDetailsLabel}
              fallback={<DiscoveryDetails discovery={current()} />}
            >
              {(label) => (
                <details>
                  <summary>{label()}</summary>
                  <DiscoveryDetails discovery={current()} compact />
                </details>
              )}
            </Show>
            <DiscoveryAuthControls
              discovery={current()}
              oidcLabel={props.copy.oidcSignInLabel ?? "Sign in with OIDC"}
              passwordInputId="mobile-password"
            />
            <Show when={savedAccountForHost(current().hostUrl)}>
              {(saved) => (
                <button
                  type="button"
                  class="secondary"
                  onClick={() => void switchAccount(saved().id)}
                >
                  {props.copy.switchToSavedAccountLabel ??
                    "保存したアカウントに切り替える"}
                </button>
              )}
            </Show>
            <button
              type="button"
              class="text-button"
              onClick={() => controller.cancelAddAccount()}
            >
              {state().addingAccount
                ? (props.copy.cancelAddAccountLabel ?? "キャンセル")
                : (props.copy.changeHostLabel ?? "接続先を変更")}
            </button>
            <p class="status" role="status" aria-live="polite">
              {startupRetry.failed() ? "" : state().status}
            </p>
          </section>
        )}
      </Show>

      <Show when={state().session ? undefined : state().lockedSession}>
        {(lockedSession) => (
          <section class="result-panel">
            <div class="panel-header">
              <div>
                <h2>{props.copy.lockedSessionTitle ?? "Session locked"}</h2>
                <p>{lockedSession().hostUrl}</p>
              </div>
              <button
                type="button"
                class="primary"
                disabled={state().unlockLoading}
                onClick={() => void controller.unlockSession()}
              >
                {props.copy.unlockSessionLabel ?? "Unlock"}
              </button>
            </div>
            <p class="status" role="status" aria-live="polite">
              {startupRetry.failed() ? "" : state().status}
            </p>
            <Show when={state().accounts.length > 1}>
              <AccountRows
                accounts={state().accounts}
                activeId={state().activeAccountId}
                activeLabel={props.copy.activeAccountLabel ?? "使用中"}
                onSelect={(id) => void switchAccount(id)}
              />
            </Show>
            <button
              type="button"
              class="secondary"
              onClick={() => void signOut()}
            >
              {props.copy.signOutLabel ??
                props.copy.signOutAccountLabel ??
                "サインアウト"}
            </button>
          </section>
        )}
      </Show>

      <Show
        when={
          state().session && !state().addingAccount ? state().discovery : undefined
        }
      >
        {(found) => (
          <section class="result-panel discovered-while-signed-in" role="status">
            <h2>
              {props.copy.discoveredWhileSignedInHeading ??
                "別の接続先が見つかりました"}
            </h2>
            <Show when={state().roundtripVerified}>
              <p class="handoff-pill roundtrip-verified" role="status">
                {props.copy.roundtripVerifiedBanner ??
                  "Takosumi から接続先を受け取りました"}
              </p>
            </Show>
            <p>{found().hostUrl}</p>
            <FirstTimeHostWarning hostUrl={found().hostUrl} />
            <div class="panel-actions">
              <Show
                when={savedAccountForHost(found().hostUrl)}
                fallback={
                  <DiscoveryAuthControls
                    discovery={found()}
                    oidcLabel={props.copy.signInToAddLabel ?? "サインインして追加"}
                    passwordInputId="mobile-password-add"
                  />
                }
              >
                {(saved) => (
                  <button
                    type="button"
                    class="primary"
                    onClick={() => void switchAccount(saved().id)}
                  >
                    {props.copy.switchToSavedAccountLabel ??
                      "保存したアカウントに切り替える"}
                  </button>
                )}
              </Show>
              <button
                type="button"
                class="text-button"
                onClick={() => controller.cancelAddAccount()}
              >
                {props.copy.dismissDiscoveryLabel ?? "閉じる"}
              </button>
            </div>
            <p class="status" aria-live="polite">
              {startupRetry.failed() ? "" : state().status}
            </p>
          </section>
        )}
      </Show>

      <Show when={state().addingAccount ? undefined : state().session}>
        {(current) => (
          <section class="result-panel">
            <div class="account-bar">
              <button
                type="button"
                class="account-current"
                aria-expanded={accountsOpen()}
                aria-label={props.copy.accountsLabel ?? "アカウント"}
                onClick={() => setAccountsOpen(!accountsOpen())}
              >
                <span>{hostLabel(current().hostUrl)}</span>
                <Show when={current().accountLabel}>
                  {(label) => <small>{label()}</small>}
                </Show>
              </button>
            </div>
            <Show when={accountsOpen()}>
              <section
                class="account-switcher"
                aria-label={props.copy.accountsLabel ?? "アカウント"}
              >
                <AccountRows
                  accounts={state().accounts}
                  activeId={state().activeAccountId}
                  activeLabel={props.copy.activeAccountLabel ?? "使用中"}
                  onSelect={(id) => void switchAccount(id)}
                  signOutLabel={props.copy.signOutAccountLabel ?? "サインアウト"}
                  onSignOut={(id) => void signOutAccount(id)}
                />
                <button
                  type="button"
                  class="secondary add-account"
                  onClick={() => addAccount()}
                >
                  {props.copy.addAccountLabel ?? "アカウントを追加"}
                </button>
              </section>
            </Show>
            <div class="panel-header">
              <div>
                <h2>{homeTitle()}</h2>
                <p>{current().hostUrl}</p>
              </div>
              <div class="panel-actions">
                <Show when={props.nativeBridge.writeClipboardText}>
                  <button
                    type="button"
                    class="icon-button"
                    aria-label={props.copy.copyHostUrlLabel ?? "URLをコピー"}
                    onClick={() => void copyHostUrl(current())}
                  >
                    {props.copy.copyHostUrlLabel ?? "URLをコピー"}
                  </button>
                </Show>
                <button
                  type="button"
                  class="icon-button"
                  aria-label={props.copy.refreshLabel}
                  disabled={state().homeLoading}
                  onClick={() => void controller.refreshHome()}
                >
                  {props.copy.refreshLabel}
                </button>
              </div>
            </div>
            <div class="metrics" aria-label={props.copy.metricsLabel}>
              <For each={props.metrics}>
                {(metric) => (
                  <div>
                    <span>{formatCount(metric.value(state().home))}</span>
                    <small>{metric.label}</small>
                  </div>
                )}
              </For>
            </div>
            <Show when={availableHostActions().length > 0}>
              <div class="quick-actions" aria-label={props.copy.shortcutsLabel}>
                <For each={availableHostActions()}>
                  {(action) => (
                    <button
                      type="button"
                      class="quick-action"
                      onClick={() => void openHostAction(current(), action)}
                    >
                      <span>{action.label}</span>
                      <small>{action.description}</small>
                    </button>
                  )}
                </For>
              </div>
            </Show>
            {renderHomeExtra(current)}
            <dl>
              <div>
                <dt>Token type</dt>
                <dd>{current().tokenType}</dd>
              </div>
              <Show when={current().expiresAt}>
                {(expiresAt) => (
                  <div>
                    <dt>Expires</dt>
                    <dd>{expiresAt()}</dd>
                  </div>
                )}
              </Show>
            </dl>
            <p class="status" role="status" aria-live="polite">
              {state().homeStatus}
            </p>
            <Show
              when={
                !startupRetry.failed() &&
                state().status &&
                state().status !== state().homeStatus
              }
            >
              {(status) => (
                <p class="status" role="status" aria-live="polite">
                  {status()}
                </p>
              )}
            </Show>
            <Show when={hostCopyStatus()}>
              {(copyStatus) => <p class="status">{copyStatus()}</p>}
            </Show>
            <Show when={state().pushStatus}>
              {(pushStatus) => <p class="status">{pushStatus()}</p>}
            </Show>
            <button
              type="button"
              class="secondary"
              onClick={() => void signOut()}
            >
              {props.copy.signOutLabel ??
                props.copy.signOutAccountLabel ??
                "サインアウト"}
            </button>
          </section>
        )}
      </Show>
    </main>
  );
}

function AccountRows(props: {
  readonly accounts: readonly MobileAccountSummary[];
  readonly activeId?: string;
  readonly activeLabel?: string;
  readonly onSelect: (accountId: string) => void;
  readonly signOutLabel?: string;
  readonly onSignOut?: (accountId: string) => void;
}) {
  return (
    <div class="known-host-list account-list">
      <For each={props.accounts}>
        {(account) => (
          <div
            class="known-host-row account-row"
            data-active={account.id === props.activeId ? "true" : undefined}
          >
            <button
              type="button"
              class="known-host account-select"
              aria-current={account.id === props.activeId ? "true" : undefined}
              onClick={() => props.onSelect(account.id)}
            >
              <span>{hostLabel(account.hostUrl)}</span>
              <small>
                {account.label ?? formatKnownHostDate(account.lastUsedAt)}
                {account.id === props.activeId && props.activeLabel
                  ? ` · ${props.activeLabel}`
                  : ""}
              </small>
            </button>
            <Show when={props.onSignOut}>
              {(onSignOut) => (
                <button
                  type="button"
                  class="known-host-remove"
                  onClick={() => onSignOut()(account.id)}
                >
                  {props.signOutLabel ?? "Sign out"}
                </button>
              )}
            </Show>
          </div>
        )}
      </For>
    </div>
  );
}

function hostLabel(hostUrl: string): string {
  try {
    return new URL(hostUrl).host;
  } catch {
    return hostUrl;
  }
}

function formatCount(value: number | undefined): string {
  return typeof value === "number" ? String(value) : "-";
}

function formatKnownHostDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "Recent";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
  }).format(date);
}

function resolveHostActionPath<Home>(
  action: MobileShellHostAction<Home>,
  context: MobileShellHostActionContext<Home>,
): string | undefined {
  return typeof action.path === "function" ? action.path(context) : action.path;
}

/** Scan affordance drawn as a QR reticle instead of the letters "QR". */
function QrGlyph() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M4 9V5.6A1.6 1.6 0 0 1 5.6 4H9M15 4h3.4A1.6 1.6 0 0 1 20 5.6V9M20 15v3.4a1.6 1.6 0 0 1-1.6 1.6H15M9 20H5.6A1.6 1.6 0 0 1 4 18.4V15"
        fill="none"
        stroke="currentColor"
        stroke-width="1.8"
        stroke-linecap="round"
      />
      <rect x="8" y="8" width="8" height="8" rx="1.4" fill="currentColor" />
    </svg>
  );
}
