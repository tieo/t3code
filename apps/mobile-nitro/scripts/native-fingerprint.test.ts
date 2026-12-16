// oxlint-disable effecttsgo/node-builtin-import -- builds a throwaway checkout on disk.
/// <reference types="node" />

import { assert, it } from "@effect/vitest";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import androidDevelopmentAssets from "../bundler/androidDevelopmentAssets.ts";
import { nativeFingerprint } from "./native-fingerprint.ts";

it("changes only for the platform whose native inputs changed", () => {
  const repo = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "nitro-fingerprint-"));
  const write = (file: string, contents: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(repo, file), contents);
  };
  const both = () => [nativeFingerprint("ios", repo), nativeFingerprint("android", repo)];
  try {
    write("pnpm-lock.yaml", "nitro-ui-core@0.3.0\neffect@4.2.0\n");
    write(".gitignore", "build/\n");
    write("apps/mobile-nitro/app.json", "{}");
    write("apps/mobile-nitro/src/App.tsx", "one");
    write("apps/mobile-nitro/ios/AppDelegate.swift", "one");
    write("apps/mobile-nitro/android/app/Main.kt", "one");
    write("apps/mobile-nitro/Modules/Kit/ios/Kit.swift", "one");
    write("apps/mobile-nitro/Modules/Kit/src/Kit.nitro.ts", "one");
    // A module that links a source kept in apps/mobile, as T3Terminal does.
    write("apps/mobile/modules/terminal/Terminal.swift", "one");
    NodeFS.symlinkSync(
      "../../../mobile/modules/terminal",
      NodePath.join(repo, "apps/mobile-nitro/Modules/Kit/core"),
    );
    NodeChildProcess.execFileSync("git", ["init", "--quiet"], { cwd: repo });
    const [ios, android] = both();

    write("apps/mobile-nitro/src/App.tsx", "two");
    write("pnpm-lock.yaml", "nitro-ui-core@0.3.0\neffect@4.3.0\n");
    write("apps/mobile-nitro/ios/build/Debug.o", "ignored");
    // Untracked and not ignored: an Xcode build creates it.
    write("apps/mobile-nitro/ios/App.xcodeproj/project.xcworkspace/Package.resolved", "{}");
    assert.deepStrictEqual(both(), [ios, android], "JavaScript, other packages, build output");

    write("apps/mobile-nitro/Modules/Kit/ios/Kit.swift", "two");
    const [iosEdited] = both();
    assert.notStrictEqual(iosEdited, ios);
    assert.deepStrictEqual(both(), [iosEdited, android], "a module's iOS source");

    write("apps/mobile/modules/terminal/Terminal.swift", "two");
    const androidLinked = nativeFingerprint("android", repo);
    assert.notStrictEqual(androidLinked, android, "a linked source");

    write("apps/mobile-nitro/src/ui/icons/send.svg", "<svg/>");
    assert.notStrictEqual(nativeFingerprint("android", repo), androidLinked, "an imported SVG");

    const [beforeFontIOS, beforeFontAndroid] = both();
    write("apps/mobile-nitro/src/assets/fonts/Body.ttf", "font bytes");
    const [afterFontIOS, afterFontAndroid] = both();
    assert.strictEqual(afterFontIOS, beforeFontIOS);
    assert.notStrictEqual(
      afterFontAndroid,
      beforeFontAndroid,
      "Android loads the packaged font by content hash",
    );
    write("apps/mobile-nitro/Modules/Kit/src/Kit.nitro.ts", "two");
    write("pnpm-lock.yaml", "nitro-ui-core@0.4.0\neffect@4.3.0\n");
    assert.notStrictEqual(nativeFingerprint("ios", repo), iosEdited, "a spec and a Nitro UI bump");
  } finally {
    NodeFS.rmSync(repo, { recursive: true, force: true });
  }
});

it("uses the packaged font only in Android Fast Refresh and preserves each locale catalog", () => {
  const name = "nitro_font_" + "a".repeat(64);
  const id = "\0nitro-asset:" + name;
  assert.isNull(androidDevelopmentAssets({ platform: "ios", mode: "development" }));
  assert.isNull(androidDevelopmentAssets({ platform: "android", mode: "production" }));
  const plugin = androidDevelopmentAssets({ platform: "android", mode: "development" })!;
  plugin.options({});
  assert.isNull(plugin.load(id));
  plugin.options({ experimental: { devMode: {} } });
  assert.isNull(plugin.load(id.slice(0, -1)));
  assert.strictEqual(plugin.load(id)?.code, `export default "${name}";`);
  assert.isNull(plugin.transform("{}", "settings.json"));
  const catalog = NodePath.resolve(import.meta.dirname, "../../mobile/src/i18n/translations");
  for (const file of NodeFS.readdirSync(catalog).filter((file) => file.endsWith(".json"))) {
    const path = NodePath.join(catalog, file);
    const text = NodeFS.readFileSync(path, "utf8");
    const transformed = plugin.transform(text, path);
    assert.ok(transformed);
    const encoded = transformed.code.slice("export default JSON.parse(".length, -2);
    assert.deepStrictEqual(JSON.parse(JSON.parse(encoded)), JSON.parse(text));
  }
});
