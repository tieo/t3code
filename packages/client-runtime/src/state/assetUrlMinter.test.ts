import { describe, expect, it } from "vite-plus/test";

import { resolveAssetUrl } from "./assetUrlMinter.ts";

describe("resolveAssetUrl", () => {
  it("keeps the peer-forward prefix of the base URL", () => {
    expect(
      resolveAssetUrl(
        "https://home.example.com/peers/env-pc/",
        "/api/attachments/upload/token.signature",
      ),
    ).toBe("https://home.example.com/peers/env-pc/api/attachments/upload/token.signature");
    expect(
      resolveAssetUrl("https://home.example.com/peers/env-pc/", "/api/assets/a.png?sig=1"),
    ).toBe("https://home.example.com/peers/env-pc/api/assets/a.png?sig=1");
  });

  it("resolves against a direct base URL and absolute references unchanged", () => {
    expect(resolveAssetUrl("http://127.0.0.1:3773/", "/api/assets/a.png")).toBe(
      "http://127.0.0.1:3773/api/assets/a.png",
    );
    expect(
      resolveAssetUrl("https://home.example.com/peers/env-pc/", "https://cdn.example.com/a.png"),
    ).toBe("https://cdn.example.com/a.png");
    expect(resolveAssetUrl("not a url", "/api/assets/a.png")).toBeNull();
  });
});
