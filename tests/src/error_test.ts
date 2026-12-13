import { expect, test } from "bun:test";
import {
  classifyMobileError,
  isMobileAbortError,
  isRetryableMobileError,
  MobileApiError,
  mobileErrorMessage,
  MobileSessionRefreshError,
  WireDecodeError,
} from "../../src/index.ts";

test("mobileErrorMessage prefers real Error messages", () => {
  expect(mobileErrorMessage(new Error("Network failed"), "Fallback")).toBe(
    "Network failed",
  );
  expect(mobileErrorMessage("nope", "Fallback")).toBe("Fallback");
  expect(mobileErrorMessage(new Error(""), "Fallback")).toBe("Fallback");
});

test("isMobileAbortError detects abort-like errors without product code", () => {
  expect(isMobileAbortError(new DOMException("Aborted", "AbortError"))).toBe(
    true,
  );
  expect(isMobileAbortError({ name: "AbortError" })).toBe(true);
  expect(isMobileAbortError(new Error("Other"))).toBe(false);
});

test("classifyMobileError distinguishes retryable, auth-expired, capability, and invalid-input errors", () => {
  expect(classifyMobileError(new DOMException("Aborted", "AbortError"))).toEqual({
    kind: "aborted",
    retryable: false,
    reauthRequired: false,
  });
  expect(classifyMobileError(new MobileSessionRefreshError(400, true))).toEqual({
    kind: "auth-expired",
    retryable: false,
    reauthRequired: true,
  });
  expect(classifyMobileError(new MobileSessionRefreshError(503, false))).toEqual({
    kind: "server",
    retryable: true,
    reauthRequired: false,
  });
  expect(classifyMobileError(new MobileApiError(401, "/api/home"))).toEqual({
    kind: "auth-expired",
    retryable: false,
    reauthRequired: true,
  });
  expect(classifyMobileError(new MobileApiError(503, "/api/home"))).toEqual({
    kind: "server",
    retryable: true,
    reauthRequired: false,
  });
  expect(classifyMobileError(new TypeError("Failed to fetch"))).toEqual({
    kind: "network",
    retryable: true,
    reauthRequired: false,
  });
  expect(classifyMobileError(new TypeError("Invalid URL"))).toEqual({
    kind: "invalid-input",
    retryable: false,
    reauthRequired: false,
  });
  expect(
    classifyMobileError(
      new WireDecodeError(
        "product well-known",
        "https://host.example/.well-known/takos",
        "Malformed JSON",
      ),
    ),
  ).toEqual({
    kind: "invalid-input",
    retryable: false,
    reauthRequired: false,
  });
  expect(
    classifyMobileError(
      new Error("Discovery request failed: 503 https://host.example/.well-known/takos"),
    ),
  ).toEqual({
    kind: "server",
    retryable: true,
    reauthRequired: false,
  });
  expect(
    classifyMobileError(
      new Error("Host is missing required capabilities: client.yurume.messages.v1."),
    ),
  ).toEqual({
    kind: "capability",
    retryable: false,
    reauthRequired: false,
  });
  expect(
    classifyMobileError(
      new Error("Host URL must use https except for loopback development hosts."),
    ),
  ).toEqual({
    kind: "invalid-input",
    retryable: false,
    reauthRequired: false,
  });
  expect(isRetryableMobileError(new MobileApiError(429, "/api/home"))).toBe(true);
  expect(isRetryableMobileError(new MobileApiError(401, "/api/home"))).toBe(false);
  // Native Tauri HTTP plugin can reject with a plain string transport error.
  expect(
    classifyMobileError(
      "error sending request for url (https://host.example/.well-known/takos)",
    ),
  ).toEqual({
    kind: "network",
    retryable: true,
    reauthRequired: false,
  });
  expect(classifyMobileError("nope")).toEqual({
    kind: "unknown",
    retryable: false,
    reauthRequired: false,
  });
});
