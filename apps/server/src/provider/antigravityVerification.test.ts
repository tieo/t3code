import { assert, describe, it } from "@effect/vitest";

import { findAntigravityVerification } from "./antigravityVerification.ts";

// The 403 body cloudcode-pa returned for retrieveUserQuotaSummary, as agy logged it.
const URL = "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn";
const BODY = `Failed to make code assist backend request (https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary): {
  "error": {
    "code": 403,
    "message": "Verify your account to continue.",
    "status": "PERMISSION_DENIED",
    "details": [
      {
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        "reason": "VALIDATION_REQUIRED",
        "domain": "cloudcode-pa.googleapis.com",
        "metadata": {
          "validation_error_message": "Verify your account to continue.",
          "validation_url_link_text": "Verify your account",
          "validation_url": "${URL}",
          "validation_learn_more_link_text": "Learn more",
          "validation_learn_more_url": "https://support.google.com/accounts?p=al_alert"
        }
      },
      {
        "@type": "type.googleapis.com/google.rpc.Help",
        "links": [{ "description": "Verify your account", "url": "${URL}" }]
      }
    ]
  }
}
W1218 04:22:38.582095 cache.go:272] Cache(retrieveUserQuotaSummary): Singleflight refresh failed`;

describe("findAntigravityVerification", () => {
  it("reads Google's message, link text and url from the 403 body", () => {
    assert.deepEqual(findAntigravityVerification(BODY), {
      message: "Verify your account to continue.",
      url: URL,
      linkText: "Verify your account",
    });
  });

  it("reads the one-line status that carries no body", () => {
    assert.deepEqual(
      findAntigravityVerification(
        "E1218 errorreport.go:282] PERMISSION_DENIED (code 403): Verify your account to continue.\n",
      ),
      { message: "Verify your account to continue." },
    );
  });

  it("ignores other 403s and other reasons", () => {
    assert.isUndefined(
      findAntigravityVerification(BODY.replace("VALIDATION_REQUIRED", "RATE_LIMIT_EXCEEDED")),
    );
    assert.isUndefined(
      findAntigravityVerification(
        "PERMISSION_DENIED (code 403): This service has been disabled in this account.",
      ),
    );
    assert.isUndefined(findAntigravityVerification(""));
  });
});
