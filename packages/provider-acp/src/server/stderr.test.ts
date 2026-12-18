import { describe, expect, it } from "vite-plus/test";

import { appendAcpStderrTail, sanitizeAcpStderrExcerpt } from "./stderr.ts";

describe("AcpStderr", () => {
  it("keeps the last 64 KiB of stderr", () => {
    const tail = appendAcpStderrTail("a".repeat(40_000), `${"b".repeat(40_000)}end`);

    expect(tail).toHaveLength(65_536);
    expect(tail.endsWith("bend")).toBe(true);
  });

  it("redacts home paths, pairing URLs, and tokens from stderr excerpts", () => {
    const excerpt = sanitizeAcpStderrExcerpt(
      [
        "Invalid project config at /Users/ada/.cursor/cli.json",
        "Authorization: Bearer secret-token-value",
        "Sign in: https://accounts.google.com/o/oauth2/v2/auth?state=oauth-state-value",
        "Visit http://localhost:5733/pair#token=ABCDEF for pairing",
        "key=sk-abcdefghijklmnopqrstuv",
      ].join("\n"),
      "/home/server",
      { HOME: "/Users/ada" },
    );

    expect(excerpt).toContain("Invalid project config at ~/.cursor/cli.json");
    expect(excerpt).toContain("Bearer [redacted]");
    expect(excerpt).toContain("[pairing-url]");
    expect(excerpt).toContain("[redacted]");
    expect(excerpt).not.toContain("secret-token-value");
    expect(excerpt).not.toContain("ABCDEF");
    expect(excerpt).toContain("[sign-in-url]");
    expect(excerpt).not.toContain("oauth-state-value");
    expect(excerpt).not.toContain("sk-abcdefghijklmnopqrstuv");
  });

  it("redacts hyphenated OpenAI project keys and header credentials", () => {
    const excerpt = sanitizeAcpStderrExcerpt(
      [
        "openai=sk-proj-abcdefghijklmnopqrstuvwxyz012345",
        "svc=sk-svcacct-abcdefghijklmnopqrstuvwxyz012345",
        "anthropic=sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345",
        "Authorization: Basic dXNlcjpwYXNz",
        "x-api-key: ant-api-key-value",
      ].join("\n"),
      "/Users/ada",
      {},
    );

    expect(excerpt).toContain("[redacted]");
    expect(excerpt).toContain("Authorization: Basic [redacted]");
    expect(excerpt).toContain("x-api-key: [redacted]");
    expect(excerpt).not.toContain("sk-proj-");
    expect(excerpt).not.toContain("sk-svcacct-");
    expect(excerpt).not.toContain("sk-ant-api03-");
    expect(excerpt).not.toContain("abcdefghijklmnopqrstuvwxyz012345");
    expect(excerpt).not.toContain("dXNlcjpwYXNz");
    expect(excerpt).not.toContain("ant-api-key-value");
  });

  it("redacts the whole key when its body contains underscores", () => {
    const excerpt = sanitizeAcpStderrExcerpt(
      [
        "anthropic=sk-ant-api03-AbCdEf_GhIjKlMnOpQr-StUvWx_yz0123456789-AA",
        "openai=sk-proj-AbCdEfGhIj_KlMnOpQrStUv-WxYz_0123456789",
      ].join("\n"),
      "/Users/ada",
      {},
    );

    expect(excerpt).toBe("anthropic=[redacted]\nopenai=[redacted]");
  });

  it("redacts Google, AWS and labelled secrets in plain and JSON forms", () => {
    const lines = [
      "auth ya29.a0AfB_byC-SomeAccessTokenValue_123",
      "maps AIzaSyA1234567890abcdefghijklmnopqrstuv",
      "aws AKIAIOSFODNN7EXAMPLE",
      "GET /cb?code=x&access_token=plainAccessValue&state=s",
      "refresh_token: plainRefreshValue",
      '{"refresh_token":"jsonRefreshValue","expires_in":3599,"api_key": "jsonApiKeyValue"}',
      "password=hunter2hunter2",
      "client secret Zm9vYmFyYmF6cXV4cXV1eGNvcmdlZ3JhdWx0",
    ];
    const excerpt = sanitizeAcpStderrExcerpt(lines.join("\n"), "/Users/ada", {});

    for (const secret of [
      "SomeAccessTokenValue",
      "AIzaSyA1234567890",
      "AKIAIOSFODNN7EXAMPLE",
      "plainAccessValue",
      "plainRefreshValue",
      "jsonRefreshValue",
      "jsonApiKeyValue",
      "hunter2hunter2",
      "Zm9vYmFyYmF6cXV4",
    ]) {
      expect(excerpt).not.toContain(secret);
    }
    expect(excerpt).toContain('"expires_in":3599');
    expect(excerpt).toContain("state=s");
  });
});
