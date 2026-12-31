import { expect, it } from "vite-plus/test";

import { systemBrowserAssetReference } from "./openAssetInSystemBrowser";

const base = "https://relay.example/peers/environment/";
const reference = "/api/assets/encoded.signature/candidate.html?revision=2#top";

it("normalizes the signing environment's loopback and relayed asset references", () => {
  expect(systemBrowserAssetReference(`http://127.0.0.1:16644${reference}`, base)).toBe(reference);
  expect(systemBrowserAssetReference(`${base}${reference.slice(1)}`, base)).toBe(reference);
});

it("leaves unrelated sites, peer routes, and ordinary browser pages alone", () => {
  expect(systemBrowserAssetReference(`https://unrelated.example${reference}`, base)).toBeNull();
  expect(
    systemBrowserAssetReference(`https://relay.example/peers/another${reference}`, base),
  ).toBeNull();
  expect(systemBrowserAssetReference("http://localhost:5173/candidate.html", base)).toBeNull();
  expect(
    systemBrowserAssetReference("http://localhost:5173/api/assets/file.html", base),
  ).toBeNull();
});
