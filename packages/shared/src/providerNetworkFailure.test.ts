import { describe, expect, it } from "@effect/vitest";

import { isNetworkFailure } from "./providerNetworkFailure.ts";

describe("isNetworkFailure", () => {
  it.each([
    "API Error: Can't reach the API server — check your internet or DNS (EAI_AGAIN)",
    "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
    "API Error: Can't reach the API server",
    "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)",
    "Connection error.",
    "Unable to connect. Is the computer able to access the url?",
    "fetch failed",
    "getaddrinfo EAI_AGAIN api.anthropic.com",
    "request to https://api.example.test failed, reason: socket hang up",
    "connect ECONNREFUSED 127.0.0.1:8080",
    "read ECONNRESET",
    "Connection failed: error sending request for url (https://chatgpt.com/backend-api/codex/responses)",
    "stream disconnected before completion: error sending request for url (https://chatgpt.com/backend-api/codex/responses)",
  ])("classifies %j as network", (message) => {
    expect(isNetworkFailure({ message })).toBe(true);
  });

  it("reads the code when the message is generic", () => {
    expect(isNetworkFailure({ message: "Provider turn failed.", code: "ETIMEDOUT" })).toBe(true);
  });

  it.each([
    "API Error: 502 Bad Gateway",
    "API Error: 503 Service Unavailable",
    "API Error: 504 Gateway Timeout",
    "Claude API is overloaded (529). Try again shortly.",
    "Claude API rate limit reached. Try again later.",
    "API Error: 401 Invalid API key",
    "Please run /login · Not logged in",
    "stream disconnected before completion: The ChatGPT user has reached their Subscription Sharing usage limit.",
    "stream disconnected before completion: error decoding response",
    "Provider turn failed.",
  ])("does not classify %j as network", (message) => {
    expect(isNetworkFailure({ message })).toBe(false);
  });

  it("never counts an HTTP answer by code", () => {
    expect(isNetworkFailure({ message: "fetch failed", code: "api_error_502" })).toBe(false);
  });
});
