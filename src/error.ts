export type MobileErrorKind =
  | "aborted"
  | "auth-expired"
  | "network"
  | "server"
  | "invalid-input"
  | "capability"
  | "unknown";

export interface MobileErrorClassification {
  readonly kind: MobileErrorKind;
  readonly retryable: boolean;
  readonly reauthRequired: boolean;
}

export function mobileErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export function isMobileAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("name" in error)) {
    return false;
  }
  return error.name === "AbortError";
}

/**
 * Classifies errors from host discovery, OIDC auth/refresh, and API calls so
 * mobile shells can choose between transient retry, re-authentication, and
 * user-input correction without brittle message parsing in every product.
 */
export function classifyMobileError(error: unknown): MobileErrorClassification {
  if (isMobileAbortError(error)) {
    return { kind: "aborted", retryable: false, reauthRequired: false };
  }
  let message: string | undefined;
  if (typeof error === "string") {
    message = error;
  } else if (typeof error === "object" && error !== null) {
    const record = error as {
      readonly name?: unknown;
      readonly status?: unknown;
      readonly rejected?: unknown;
      readonly message?: unknown;
    };
    if (record.name === "MobileSessionRefreshError") {
      if (record.rejected === true) {
        return { kind: "auth-expired", retryable: false, reauthRequired: true };
      }
      return { kind: "server", retryable: true, reauthRequired: false };
    }
    if (record.name === "MobileApiError" && typeof record.status === "number") {
      return classifyHttpStatus(record.status);
    }
    if (record.name === "WireDecodeError") {
      return { kind: "invalid-input", retryable: false, reauthRequired: false };
    }
    if (typeof record.message === "string") {
      message = record.message;
    }
  }
  if (typeof message === "string") {
    const statusMatch =
      /\b(?:Discovery request|OIDC discovery|OIDC token exchange|Host sign-in|Host sign-out|Mobile API request) failed:\s*(\d{3})\b/u.exec(
        message,
      );
    if (statusMatch) {
      const status = Number(statusMatch[1]);
      if (Number.isInteger(status)) return classifyHttpStatus(status);
    }
    if (/missing required capabilities/iu.test(message)) {
      return { kind: "capability", retryable: false, reauthRequired: false };
    }
    if (
      /expired|no pending mobile sign-in|no refresh token|not authorized|unauthorized/iu.test(
        message,
      )
    ) {
      return { kind: "auth-expired", retryable: false, reauthRequired: true };
    }
    if (
      /network|failed to fetch|load failed|fetch failed|unable to connect|error sending request|connection refused|connection reset|broken pipe|tls handshake|channel closed|timed? ?out|econn|enotfound|ehostunreach|enetunreach|offline|socket|dns/iu.test(
        message,
      )
    ) {
      return { kind: "network", retryable: true, reauthRequired: false };
    }
    if (
      /must use https|must use http or https|valid url|invalid url|control characters|must not include credentials|mismatch|invalid|duplicate|unsupported|is required|too long/iu.test(
        message,
      )
    ) {
      return {
        kind: "invalid-input",
        retryable: false,
        reauthRequired: false,
      };
    }
  }
  return { kind: "unknown", retryable: false, reauthRequired: false };
}

export function isRetryableMobileError(error: unknown): boolean {
  return classifyMobileError(error).retryable;
}

function classifyHttpStatus(status: number): MobileErrorClassification {
  if (status === 401 || status === 403) {
    return { kind: "auth-expired", retryable: false, reauthRequired: true };
  }
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return { kind: "server", retryable: true, reauthRequired: false };
  }
  if (status >= 400 && status <= 499) {
    return { kind: "invalid-input", retryable: false, reauthRequired: false };
  }
  return { kind: "unknown", retryable: false, reauthRequired: false };
}
