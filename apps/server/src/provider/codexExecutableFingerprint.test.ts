import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { codexExecutableFingerprint } from "./codexExecutableFingerprint.ts";

const fakeCodex = (version: string) => `#!/bin/sh\necho "codex-cli ${version}"\n`;

it.effect("a Codex replaced on PATH between two spawns has a different fingerprint", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const bin = path.join(root, "bin");
    const store = path.join(root, "store");
    yield* fs.makeDirectory(bin, { recursive: true });
    yield* fs.makeDirectory(store, { recursive: true });
    const env = { PATH: bin };
    const install = (version: string) =>
      Effect.gen(function* () {
        const target = path.join(store, `codex-${version}`);
        yield* fs.writeFileString(target, fakeCodex(version));
        yield* fs.chmod(target, 0o755);
        yield* fs.remove(path.join(bin, "codex"), { force: true });
        yield* fs.symlink(target, path.join(bin, "codex"));
      });

    yield* install("0.173.0");
    const first = yield* codexExecutableFingerprint("codex", env);
    assert.isNotNull(first);
    assert.equal(yield* codexExecutableFingerprint("codex", env), first);

    yield* install("0.177.3");
    const second = yield* codexExecutableFingerprint("codex", env);
    assert.isNotNull(second);
    assert.notEqual(second, first);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a Codex overwritten in place has a different fingerprint", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const binary = path.join(root, "codex");
    yield* fs.writeFileString(binary, fakeCodex("0.173.0"));
    yield* fs.chmod(binary, 0o755);
    const first = yield* codexExecutableFingerprint(binary, {});
    yield* fs.writeFileString(binary, `${fakeCodex("0.177.3")}# padding\n`);
    assert.notEqual(yield* codexExecutableFingerprint(binary, {}), first);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a missing Codex has no fingerprint, which reads as unknown", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.makeTempDirectoryScoped();
    assert.isNull(yield* codexExecutableFingerprint("codex", { PATH: root }));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
