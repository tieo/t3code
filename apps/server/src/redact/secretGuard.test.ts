import { assert, describe, it } from "@effect/vitest";

import { guardedOutput } from "../jobs/jobRunner.ts";
import { EMPTY_SECRET_STREAM, pushSecretStream, scrubDeep, scrubSecrets } from "./secretGuard.ts";

// Synthetic values, assembled so no scanner reads the source as a leak.
const TOKEN = ["ghp", "Syn7heticValue0123456789abcdefXYZ0ab"].join("_");
const KEY = ["-----BEGIN RSA ", "PRIVATE KEY-----"].join("");
const KEY_CLOSE = ["-----END RSA ", "PRIVATE KEY-----"].join("");

function stream(chunks: ReadonlyArray<string>): string {
  let state = EMPTY_SECRET_STREAM;
  let shown = "";
  for (const chunk of chunks) {
    const next = pushSecretStream(state, chunk);
    state = next.state;
    shown += next.text;
    assert.notInclude(shown, TOKEN.slice(0, 12));
  }
  return shown + pushSecretStream(state, "", true).text;
}

// state:svc.data=current,shell-or-markup-characters
describe("secretGuard", () => {
  it("removes a secret split at every position, keeping the neighbours", () => {
    const line = `before 1\nAuthorization: Bearer ${TOKEN}\nafter 2\n`;
    const expected = "before 1\nAuthorization: Bearer [redacted]\nafter 2\n";
    for (let at = 1; at < line.length; at++) {
      assert.strictEqual(stream([line.slice(0, at), line.slice(at)]), expected, `split at ${at}`);
    }
    assert.strictEqual(stream([...line]), expected);
  });

  it("sees through terminal escapes", () => {
    const colored = `key: \x1b[31m${TOKEN.slice(0, 9)}\x1b[1m${TOKEN.slice(9)}\x1b[0m done`;
    assert.strictEqual(scrubSecrets(colored), "key: \x1b[31m[redacted]\x1b[0m done");
  });

  it("removes a value whose tail was cut off", () => {
    assert.strictEqual(scrubSecrets(`x ${TOKEN.slice(0, 18)}`), "x [redacted]");
    assert.strictEqual(stream([`x ${TOKEN.slice(0, 18)}`]), "x [redacted]");
    // Two characters short of the full length: the next line is not part of it.
    assert.strictEqual(scrubSecrets(`${TOKEN.slice(0, 38)}\nafter`), "[redacted]\nafter");
  });

  it("keeps a private key hidden across chunks", () => {
    const shown = stream([
      "a\n",
      `${KEY}\n`,
      "MIIsynthetic1\n",
      "synthetic2\n",
      `${KEY_CLOSE}\nb\n`,
    ]);
    assert.strictEqual(shown, "a\n[redacted]\nb\n");
  });

  it("removes assignments, URL passwords and known shapes", () => {
    assert.strictEqual(
      scrubSecrets("export API_TOKEN=abc123def456ghi789\n"),
      "export API_TOKEN=[redacted]\n",
    );
    assert.strictEqual(
      scrubSecrets("postgres://app:p4ssw0rd@db.local/x"),
      "postgres://app:[redacted]@db.local/x",
    );
    assert.deepStrictEqual(scrubDeep({ output: [`got ${TOKEN}`], exitCode: 0 }), {
      output: ["got [redacted]"],
      exitCode: 0,
    });
  });

  it("finds a fixed-length token wrapped at any position, leaving the next line", () => {
    const sha = "9f2c1b7e4a0d3c5f8a6b2e1d0c9f8a7b6e5d4c3b";
    const fine = ["github", "pat", "Syn7".repeat(20) + "Zz"].join("_");
    assert.strictEqual(TOKEN.length, 40);
    assert.strictEqual(fine.length, 93);
    const breaks = ["\n", "\n\n\n", "\r\n    ", '"\n+ "', '" +\n  "', "\n+", "\n> ", "\\\n  "];
    for (const token of [TOKEN, fine]) {
      for (let at = 1; at < token.length; at++) {
        for (const gap of breaks) {
          const text = `a: ${token.slice(0, at)}${gap}${token.slice(at)}\n${sha}\n`;
          const expected = `a: [redacted]\n${sha}\n`;
          const label = `${token.length} at ${at} ${JSON.stringify(gap)}`;
          assert.strictEqual(scrubSecrets(text), expected, label);
          const first = `a: ${token.slice(0, at)}${gap}`;
          assert.strictEqual(stream([first, text.slice(first.length)]), expected, label);
        }
      }
      const thirds = `${token.slice(0, 2)}\r\n  ${token.slice(2, 17)}\r\n  ${token.slice(17)}`;
      assert.strictEqual(scrubSecrets(thirds), "[redacted]");
      assert.strictEqual(stream([...`${thirds} ${sha}`]), `[redacted] ${sha}`);
      assert.strictEqual(stream([sha, "\n", token]), `${sha}\n[redacted]`);
    }
  });

  it("scrubs a job's output as it is written", () => {
    const written: Array<Buffer> = [];
    const guard = guardedOutput((chunk) => written.push(chunk));
    const bytes = Buffer.from([0xff, 0xfe, 0x0a]);
    guard.write(bytes);
    guard.write(Buffer.from(TOKEN.slice(0, 6)));
    guard.write(Buffer.from(`${TOKEN.slice(6)}\ndone`));
    guard.end();
    assert.deepStrictEqual(
      Buffer.concat(written),
      Buffer.concat([bytes, Buffer.from("[redacted]\ndone")]),
    );
  });

  it("leaves ordinary output byte-identical", () => {
    const ordinary = [
      "risk-assessment-for-the-2026-release-plan",
      "https://shop.example/s-anzeige/sk-kiosk-20cm-ovp/3601588",
      "MAX_TOKENS=100000 TOKEN_FILE=/run/secrets/token1",
      "const token = getToken(); // Bearer authentication",
      "https://user@example.com/a:b?c=1 sha256:9f2c1b7e4a",
      "PASSWORD=$DB_PASSWORD SECRET=${VAULT_SECRET}",
      "\x1b[32mok\x1b[0m 12 passed",
    ].join("\n");
    assert.strictEqual(scrubSecrets(ordinary), ordinary);
    assert.strictEqual(stream([...ordinary]), ordinary);
  });
});
