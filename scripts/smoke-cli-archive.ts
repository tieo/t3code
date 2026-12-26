#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NetService from "@t3tools/shared/Net";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { windowsSystemTar } from "./lib/windows-tar.ts";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export class CliArchiveSmokeError extends Schema.TaggedError<CliArchiveSmokeError>()(
  "CliArchiveSmokeError",
  { step: Schema.String, detail: Schema.String },
) {
  override get message(): string {
    return `CLI archive smoke test failed while ${this.step}: ${this.detail}`;
  }
}

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const runExecutable = Effect.fn("runExecutable")(function* (
  executable: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string> = { HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TEMP: cwd },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(executable, args, {
      cwd,
      // Isolate system Node and inherited launcher context from the archive smoke check.
      env: { PATH: "", ...env },
      extendEnv: false,
    }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode };
});

const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const PROBE_PROVIDER = "replay";
const REPLAY_AGENT = new URL("../apps/server/scripts/dev-replay-agent.ts", import.meta.url);

/** Mints a probe token with the archive's own CLI and runs `t3 probe` against its server. */
const probeServer = Effect.fn("probeServer")(function* (
  executable: string,
  cwd: string,
  env: Record<string, string>,
  port: number,
) {
  const issued = yield* runExecutable(
    executable,
    [
      "auth",
      "session",
      "issue",
      "--scope",
      "orchestration:read",
      "--scope",
      "orchestration:operate",
      "--label",
      "release probe",
      "--token-only",
    ],
    cwd,
    env,
  );
  if (issued.exitCode !== 0) {
    return yield* new CliArchiveSmokeError({
      step: "issuing a probe token",
      detail: `exit ${String(issued.exitCode)}\n${issued.stdout}${issued.stderr}`,
    });
  }
  return yield* runExecutable(
    executable,
    [
      "probe",
      "--origin",
      `http://127.0.0.1:${String(port)}`,
      "--provider",
      PROBE_PROVIDER,
      "--model",
      "multi-turn",
    ],
    cwd,
    { ...env, T3CODE_PROBE_TOKEN: issued.stdout.trim() },
  );
});

const smokeCliArchive = Effect.fn("smokeCliArchive")(function* (input: {
  readonly archive: Option.Option<string>;
  readonly dir: Option.Option<string>;
  readonly expectVersion: string;
}) {
  if (Option.isSome(input.archive) === Option.isSome(input.dir)) {
    return yield* new CliArchiveSmokeError({
      step: "parsing arguments",
      detail: "pass exactly one of --archive or --dir",
    });
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const scratch = yield* fs.makeTempDirectory({ prefix: "t3-cli-smoke-" });
  // Windows can briefly retain executable locks; cleanup retries but must not fail a successful smoke check.
  yield* Effect.addFinalizer(() =>
    fs.remove(scratch, { recursive: true }).pipe(
      Effect.retry({ times: 10, schedule: Schedule.spaced("500 millis") }),
      Effect.catch((error) =>
        Effect.logWarning(`[cli-smoke] could not remove ${scratch}: ${error.message}`),
      ),
    ),
  );

  let root: string;
  let contentDir: string;
  if (Option.isSome(input.dir)) {
    contentDir = input.dir.value;
    root = path.basename(contentDir);
  } else if (Option.isSome(input.archive)) {
    // Windows bsdtar reads zip; Git Bash's GNU tar does not.
    const tar = platform === "win32" ? windowsSystemTar() : "tar";
    const extract = yield* spawner
      .spawn(ChildProcess.make(tar, ["-xf", input.archive.value, "-C", scratch]))
      .pipe(Effect.flatMap((child) => child.exitCode));
    if (Number(extract) !== 0) {
      return yield* new CliArchiveSmokeError({
        step: "extracting the archive",
        detail: `tar exited with ${String(extract)}`,
      });
    }
    const [extracted] = yield* fs.readDirectory(scratch);
    if (extracted === undefined) {
      return yield* new CliArchiveSmokeError({
        step: "extracting the archive",
        detail: "the archive was empty",
      });
    }
    root = extracted;
    contentDir = path.join(scratch, root);
  } else {
    return yield* new CliArchiveSmokeError({
      step: "parsing arguments",
      detail: "pass exactly one of --archive or --dir",
    });
  }
  const executable = path.join(contentDir, platform === "win32" ? "t3.exe" : "t3");
  const bundledLibatomic = path.join(contentDir, "lib/libatomic.so.1");
  for (const required of [
    executable,
    path.join(contentDir, "client/index.html"),
    path.join(contentDir, "client/.vite/manifest.json"),
    ...(platform === "linux" ? [bundledLibatomic, `${bundledLibatomic}.LICENSE`] : []),
  ]) {
    if (!(yield* fs.exists(required))) {
      return yield* new CliArchiveSmokeError({
        step: "checking the archive layout",
        detail: `missing ${path.relative(contentDir, required)}`,
      });
    }
  }

  // The runner has libatomic installed; fresh Ubuntu servers do not.
  if (platform === "linux") {
    const ldd = yield* spawner.string(ChildProcess.make("ldd", [executable]));
    // Older glibc prints the path as given, newer prints it resolved; compare both resolved.
    const loaded = /libatomic\.so\.1 => (\/.*) \(0x[0-9a-f]+\)/.exec(ldd)?.[1];
    if (
      loaded === undefined ||
      (yield* fs.realPath(loaded)) !== (yield* fs.realPath(bundledLibatomic))
    ) {
      return yield* new CliArchiveSmokeError({
        step: "checking that t3 loads the bundled libatomic",
        detail: ldd,
      });
    }
  }

  // Keep temporary writes out of contentDir when smoking a staged directory before archiving.
  const probeEnv = { HOME: scratch, USERPROFILE: scratch, TMPDIR: scratch, TEMP: scratch };
  const version = yield* runExecutable(executable, ["--version"], contentDir, probeEnv);
  if (version.exitCode !== 0 || !version.stdout.includes(input.expectVersion)) {
    return yield* new CliArchiveSmokeError({
      step: "running --version",
      detail: `exit ${String(version.exitCode)}\n${version.stdout}${version.stderr}`,
    });
  }

  // The service launcher loads outside the embedded CLI; without T3CODE_HOME it exits right away.
  const launcher = yield* runExecutable(executable, ["__service-launcher"], contentDir, probeEnv);
  if (launcher.exitCode !== 1 || !launcher.stderr.includes("T3CODE_HOME is required")) {
    return yield* new CliArchiveSmokeError({
      step: "running __service-launcher",
      detail: `exit ${String(launcher.exitCode)}\n${launcher.stdout}${launcher.stderr}`,
    });
  }

  const net = yield* NetService.NetService;
  const port = yield* net.findAvailablePort(47700);
  const home = path.join(scratch, "home");
  const serverEnv = {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: scratch,
    TEMP: scratch,
    T3CODE_HOME: home,
    // The archive has a release channel built in, so its events would
    // look like a real new install.
    T3CODE_TELEMETRY_ENABLED: "false",
  };
  // The probe's turn runs on the replay agent: free, and no provider account in the build.
  yield* fs.makeDirectory(path.join(home, "userdata"), { recursive: true });
  const settings = yield* encodeJsonString({
    providerInstances: {
      [PROBE_PROVIDER]: {
        driver: "acpRegistry",
        displayName: "Replay",
        enabled: true,
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs: [yield* path.fromFileUrl(REPLAY_AGENT)],
        },
      },
    },
  });
  yield* fs.writeFileString(path.join(home, "userdata/settings.json"), settings);
  const server = yield* spawner.spawn(
    ChildProcess.make(
      executable,
      ["serve", "--host", "127.0.0.1", "--port", String(port), "--no-browser"],
      { cwd: contentDir, env: { PATH: "", ...serverEnv }, extendEnv: false },
    ),
  );
  const output = yield* Effect.forkScoped(
    Effect.all([collect(server.stdout), collect(server.stderr)]),
  );
  const httpClient = yield* HttpClient.HttpClient;
  // Probes can hang during server initialization; bound each request as SSH readiness does.
  const probe = httpClient.execute(HttpClientRequest.get(`http://127.0.0.1:${String(port)}/`)).pipe(
    Effect.map((response) => response.status === 200),
    Effect.timeout(Duration.seconds(2)),
    Effect.orElseSucceed(() => false),
  );
  const pollUntilReady = Effect.gen(function* () {
    while (!(yield* probe)) {
      yield* Effect.sleep(Duration.millis(250));
    }
    return true;
  });
  const ready = yield* pollUntilReady.pipe(
    Effect.timeout(Duration.seconds(30)),
    Effect.orElseSucceed(() => false),
  );
  // The same probe deploy checks run: a client signs in, runs a turn and deletes its thread.
  const probed = ready ? yield* probeServer(executable, contentDir, serverEnv, port) : undefined;
  yield* server.kill({ killSignal: "SIGTERM" }).pipe(Effect.ignore);
  yield* server.exitCode.pipe(Effect.timeout(Duration.seconds(10)), Effect.ignore);
  const [stdout, stderr] = yield* Fiber.join(output).pipe(
    Effect.timeout(Duration.seconds(5)),
    Effect.orElseSucceed(() => ["", ""] as const),
  );
  if (!ready) {
    return yield* new CliArchiveSmokeError({
      step: "serving from the extracted archive",
      detail: `no 200 from / within 30s\n${stdout}${stderr}`,
    });
  }
  if (probed !== undefined && probed.exitCode !== 0) {
    return yield* new CliArchiveSmokeError({
      step: "probing the served archive",
      detail: `t3 probe exited ${String(probed.exitCode)}\n${probed.stdout}${probed.stderr}\n${stdout}${stderr}`,
    });
  }
  yield* Effect.log(
    `[cli-smoke] ${root}: --version and __service-launcher passed, serve answered on ${String(port)} and t3 probe passed:\n${probed?.stdout ?? ""}`,
  );
});

const command = Command.make(
  "smoke-cli-archive",
  {
    archive: Flag.String("archive").pipe(Flag.optional),
    dir: Flag.String("dir").pipe(Flag.optional),
    expectVersion: Flag.String("expect-version"),
  },
  (input) => smokeCliArchive(input).pipe(Effect.scoped),
).pipe(Command.withDescription("Extract a CLI archive (or use --dir) and run its executable."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Logger.layer([Logger.consolePretty()]),
        NodeServices.layer,
        NetService.layer,
        FetchHttpClient.layer,
      ),
    ),
    NodeRuntime.runMain,
  );
}
