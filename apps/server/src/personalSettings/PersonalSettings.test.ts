import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";

import * as EnvironmentTheme from "../environmentTheme.ts";
import * as Keybindings from "../keybindings.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import { PersonalSettings, layer as personalSettingsLayer } from "./PersonalSettings.ts";
import { layer as seatGroupAdapterLayer } from "./seatGroupAdapter.ts";
import {
  DEFAULT_SERVER_SETTINGS,
  type ModelChainEntry,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";

const claudePersonal: ModelChainEntry = {
  driver: ProviderDriverKind.make("claudeAgent"),
  model: "claude-opus-5-5",
  seatGroup: "personal",
};
const antigravityPersonal: ModelChainEntry = {
  driver: ProviderDriverKind.make("antigravity"),
  model: "claude-opus-5-5",
  seatGroup: "personal",
};
const codexPersonal: ModelChainEntry = {
  driver: ProviderDriverKind.make("codex"),
  model: "gpt-6.2-sol",
  seatGroup: "personal",
};
const geminiPersonal: ModelChainEntry = {
  driver: ProviderDriverKind.make("antigravity"),
  model: "gemini-4-neon",
  seatGroup: "personal",
};
const serverChain = [claudePersonal, antigravityPersonal, codexPersonal, geminiPersonal];

const instances = (
  record: Record<string, ServerSettings["providerInstances"][ProviderInstanceId]>,
) => record as ServerSettings["providerInstances"];

const serverSettings: Partial<ServerSettings> = {
  providerInstances: instances({
    [ProviderInstanceId.make("claudePersonal")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      seatGroup: "personal",
    },
    [ProviderInstanceId.make("antigravityPersonal")]: {
      driver: ProviderDriverKind.make("antigravity"),
      seatGroup: "personal",
      enabled: true,
    },
    [ProviderInstanceId.make("codexPersonal")]: {
      driver: ProviderDriverKind.make("codex"),
      seatGroup: "personal",
    },
  }),
  modelChain: serverChain,
  continueLimitedThreadsDownModelChain: true,
};

// The work laptop: only Claude Work and Claude Home run there; codex is left unconfigured.
const laptopSettings: Partial<ServerSettings> = {
  providerInstances: instances({
    [ProviderInstanceId.make("claudeWork")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      seatGroup: "work",
    },
    [ProviderInstanceId.make("claudeHome")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      seatGroup: "personal",
    },
  }),
};

/** Server settings with a live change stream, as the real service has. */
class Refused extends Schema.TaggedError<Refused>()("Refused", { key: Schema.String }) {}

/** Server settings with a live change stream, as the real service has. `refuse` fails a patch naming that key. */
const fakeServerSettings = (initial: Partial<ServerSettings>, refuse?: keyof ServerSettings) =>
  Layer.effect(
    ServerSettingsModule.ServerSettingsService,
    Effect.gen(function* () {
      const current = yield* Ref.make<ServerSettings>({ ...DEFAULT_SERVER_SETTINGS, ...initial });
      const changes = yield* PubSub.unbounded<ServerSettings>();
      const updateSettings = (
        patch: Partial<ServerSettings>,
      ): Effect.Effect<ServerSettings, Refused> =>
        refuse !== undefined && refuse in patch
          ? Effect.fail(new Refused({ key: refuse }))
          : Ref.updateAndGet(current, (settings) => ({ ...settings, ...patch })).pipe(
              Effect.tap((next) => PubSub.publish(changes, next)),
            );
      return {
        getSettings: Ref.get(current),
        updateSettings,
        updateSettingsIf: (
          patch: Partial<ServerSettings>,
          unchanged: (settings: ServerSettings) => boolean,
        ): Effect.Effect<Option.Option<ServerSettings>, Refused> =>
          Ref.get(current).pipe(
            Effect.flatMap((settings) =>
              unchanged(settings) ? Effect.asSome(updateSettings(patch)) : Effect.succeedNone,
            ),
          ),
        subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
        streamChanges: Stream.fromPubSub(changes),
      } as unknown as ServerSettingsModule.ServerSettingsService["Service"];
    }),
  );

const SEED = { personalSettingsSeedEnvironmentId: EnvironmentId.make("server") };

const machine = (
  id: string,
  settings: Partial<ServerSettings>,
  options: {
    readonly config?: Layer.Layer<ServerConfig.ServerConfig, never, never>;
    readonly refuse?: keyof ServerSettings;
  } = {},
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      personalSettingsLayer.pipe(
        Layer.provideMerge(Keybindings.layer),
        Layer.provideMerge(EnvironmentTheme.layer),
        Layer.provideMerge(fakeServerSettings({ ...SEED, ...settings }, options.refuse)),
        Layer.provide(seatGroupAdapterLayer),
        Layer.provideMerge(
          options.config ??
            ServerConfig.layerTest(process.cwd(), { prefix: `t3-personal-${id}-` }).pipe(
              Layer.provide(NodeServices.layer),
            ),
        ),
        Layer.provide(
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make(id)),
            getDescriptor: Effect.die("unused"),
          }),
        ),
        Layer.provide(NodeServices.layer),
      ),
    );
    return {
      shortcuts: yield* Effect.provide(Keybindings.Keybindings, context),
      theme: yield* Effect.provide(EnvironmentTheme.EnvironmentThemeService, context),
      personal: yield* Effect.provide(PersonalSettings, context),
      settings: yield* Effect.provide(ServerSettingsModule.ServerSettingsService, context),
      config: yield* Effect.provide(ServerConfig.ServerConfig, context),
    };
  });

const SERVER = EnvironmentId.make("server");

const CUT_SHORT_FILE = JSON.stringify({
  entries: {
    "server.modelChain": { value: serverChain, setAt: "000001000000000.000000", by: "server" },
  },
  applied: { modelChain: [] },
});
const LAPTOP = EnvironmentId.make("laptop");

/** Lets the forked watcher take the change events already published. */
const drain = Effect.repeat(Effect.yieldNow, { times: 20 });

const runsOnLaptop = (entry: ModelChainEntry) => entry.driver === "claudeAgent";

describe("personal settings between server and the work laptop", () => {
  it.live(
    "copies edited shortcuts without publishing defaults or accepting shortcut edits from the client RPC",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const first = yield* machine("server", {});
          const second = yield* machine("laptop", {});
          expect((yield* first.personal.document).entries["keybindings.rules"]).toBeUndefined();
          yield* first.personal.recordClientEdits({ "keybindings.rules": [] });
          expect((yield* first.personal.document).entries["keybindings.rules"]).toBeUndefined();
          const rule = { key: "mod+shift+9", command: "sidebar.toggle" } as const;
          const change = yield* first.personal.changes.pipe(
            Stream.take(1),
            Stream.runHead,
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* first.shortcuts.upsertKeybindingRule(rule);
          yield* Fiber.join(change);
          yield* second.personal.merge(yield* first.personal.document, SERVER);
          const fs = yield* FileSystem.FileSystem;
          const read = fs
            .readFileString(second.config.keybindingsConfigPath)
            .pipe(Effect.map((s) => JSON.parse(s)));
          expect(yield* read).toContainEqual(rule);
          expect(yield* second.shortcuts.replaceSyncedRules([], () => false)).toBe(false);
          expect(yield* read).toContainEqual(rule);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("copies a published theme and its selection, and keeps an edit made meanwhile", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* machine("server", {});
        const laptop = yield* machine("laptop", {});
        const neon = {
          name: "Neon",
          appearance: "dark",
          canvas: "#101010",
          accent: "#00ff88",
        } as const;
        yield* server.theme.apply({ themeId: "neon", theme: neon, appearance: "dark" });
        yield* Effect.repeat(
          Effect.yieldNow.pipe(
            Effect.andThen(server.personal.document),
            Effect.map((document) => document.entries["server.defaultTheme"] !== undefined),
          ),
          { until: (ready) => ready },
        ).pipe(Effect.timeout("10 seconds"));
        yield* laptop.personal.merge(yield* server.personal.document, SERVER);
        const served = yield* laptop.theme.read();
        expect(served.current).toBe("neon");
        expect(served.themes.map((theme) => theme.id)).toEqual(["neon"]);
        expect((yield* laptop.settings.getSettings).defaultAppearance).toBe("dark");

        const fs = yield* FileSystem.FileSystem;
        const second = yield* machine("second", {});
        yield* fs.writeFileString(
          `${second.config.environmentThemesDir}/mine.json`,
          JSON.stringify({
            name: "Mine",
            appearance: "light",
            canvas: "#ffffff",
            accent: "#0000ff",
          }),
        );
        yield* second.personal.merge(yield* server.personal.document, SERVER);
        expect((yield* second.theme.read()).themes.map((theme) => theme.id)).toEqual(["mine"]);
        expect(yield* second.theme.replaceSyncedThemes({}, () => false)).toBe(false);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("gives the laptop server's model list, without a step the laptop has no seat for", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* machine("server", serverSettings);
        const laptop = yield* machine("laptop", laptopSettings);

        yield* laptop.personal.merge(yield* server.personal.document, SERVER);
        yield* drain;

        const applied = yield* laptop.settings.getSettings;
        expect(applied.modelChain).toEqual([claudePersonal]);
        expect(applied.continueLimitedThreadsDownModelChain).toBe(true);
        expect(applied.modelChain.every(runsOnLaptop)).toBe(true);
        // The laptop keeps the whole list for the machines it passes it on to.
        const document = yield* laptop.personal.document;
        expect(document.entries["server.modelChain"]?.value).toEqual(serverChain);
        expect(document.entries["server.modelChain"]?.by).toBe("server");
      }),
    ),
  );

  it.live("never gives the laptop an Antigravity or Codex step it could run", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // Unpinned steps and a codex step with no seat group: the default codex instance the
        // laptop has unconfigured must not take them.
        const server = yield* machine("server", {
          ...serverSettings,
          modelChain: [
            { driver: ProviderDriverKind.make("codex"), model: "gpt-6.2-sol" },
            { driver: ProviderDriverKind.make("antigravity"), model: "gemini-4-neon" },
            claudePersonal,
          ],
        });
        const laptop = yield* machine("laptop", laptopSettings);
        yield* laptop.personal.merge(yield* server.personal.document, SERVER);
        yield* drain;
        const applied = yield* laptop.settings.getSettings;
        expect(applied.modelChain.map((entry) => entry.driver)).toEqual(["claudeAgent"]);
      }),
    ),
  );

  // The synced chain's ungrouped muse step must not match a grouped seat: an entry
  // without a group serves only seats without one; the grouped step stays.
  // state:svc.host=same-host,other-host
  it.live("never gives the laptop an ungrouped step only a grouped seat could serve", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const ungroupedMuse: ModelChainEntry = {
          driver: ProviderDriverKind.make("muse"),
          model: "muse-ember-1.1",
        };
        const groupedMuse: ModelChainEntry = { ...ungroupedMuse, seatGroup: "personal" };
        const server = yield* machine("server", {
          ...serverSettings,
          modelChain: [ungroupedMuse, groupedMuse, claudePersonal],
        });
        const laptop = yield* machine("laptop", {
          providerInstances: instances({
            [ProviderInstanceId.make("claudeWork")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              seatGroup: "work",
            },
            [ProviderInstanceId.make("claudeHome")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              seatGroup: "personal",
            },
            [ProviderInstanceId.make("musePersonal")]: {
              driver: ProviderDriverKind.make("muse"),
              seatGroup: "personal",
              enabled: true,
            },
          }),
        });
        yield* laptop.personal.merge(yield* server.personal.document, SERVER);
        yield* drain;
        const applied = yield* laptop.settings.getSettings;
        expect(applied.modelChain).toEqual([groupedMuse, claudePersonal]);
        expect(applied.modelChain).not.toContainEqual(ungroupedMuse);
      }),
    ),
  );

  // A host declaring only the work group must never apply a personal-group entry, even
  // when an enabled personal instance of that driver is configured on it.
  // state:svc.host=other-host
  it.live("never applies another host class's grouped entries on the work host", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const workClaude: ModelChainEntry = {
          driver: ProviderDriverKind.make("claudeAgent"),
          model: "claude-opus-5-5",
          seatGroup: "work",
        };
        const personalMuse: ModelChainEntry = {
          driver: ProviderDriverKind.make("muse"),
          model: "muse-ember-1.1",
          seatGroup: "personal",
        };
        const chain = [workClaude, personalMuse, claudePersonal];
        const server = yield* machine("server", { ...serverSettings, modelChain: chain });
        const workHost = yield* machine("workhost", {
          hostSeatGroups: ["work"],
          providerInstances: instances({
            [ProviderInstanceId.make("claudeWork")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              seatGroup: "work",
            },
            [ProviderInstanceId.make("claudeHome")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              seatGroup: "personal",
            },
            [ProviderInstanceId.make("musePersonal")]: {
              driver: ProviderDriverKind.make("muse"),
              seatGroup: "personal",
              enabled: true,
            },
          }),
        });
        yield* workHost.personal.merge(yield* server.personal.document, SERVER);
        yield* drain;
        const applied = yield* workHost.settings.getSettings;
        expect(applied.modelChain).toEqual([workClaude]);
        // The synced document keeps the whole union for the machines it belongs on.
        const document = yield* workHost.personal.document;
        expect(document.entries["server.modelChain"]?.value).toEqual(chain);

        // A local edit here keeps the personal steps in the document it sends back.
        const workSonnet: ModelChainEntry = { ...workClaude, model: "claude-sonnet-5-5" };
        yield* workHost.settings.updateSettings({ modelChain: [workSonnet] });
        yield* drain;
        yield* server.personal.merge(yield* workHost.personal.document, LAPTOP);
        yield* drain;
        const back = yield* server.personal.document;
        expect(back.entries["server.modelChain"]?.value).toEqual(
          expect.arrayContaining([workSonnet, personalMuse, claudePersonal]),
        );
      }),
    ),
  );

  it.live("keeps the instance rule on a host declaring no seat groups", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const groupedMuse: ModelChainEntry = {
          driver: ProviderDriverKind.make("muse"),
          model: "muse-ember-1.1",
          seatGroup: "personal",
        };
        const server = yield* machine("server", {
          ...serverSettings,
          modelChain: [groupedMuse],
        });
        const undeclared = yield* machine("undeclared", {
          hostSeatGroups: [],
          providerInstances: instances({
            [ProviderInstanceId.make("musePersonal")]: {
              driver: ProviderDriverKind.make("muse"),
              seatGroup: "personal",
              enabled: true,
            },
          }),
        });
        yield* undeclared.personal.merge(yield* server.personal.document, SERVER);
        yield* drain;
        expect((yield* undeclared.settings.getSettings).modelChain).toEqual([groupedMuse]);
      }),
    ),
  );

  it.live("carries an edit made on the laptop back to server without losing server's steps", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* machine("server", serverSettings);
        const laptop = yield* machine("laptop", laptopSettings);
        yield* laptop.personal.merge(yield* server.personal.document, SERVER);
        yield* drain;

        const sonnet: ModelChainEntry = {
          driver: ProviderDriverKind.make("claudeAgent"),
          model: "claude-sonnet-5-5",
          seatGroup: "personal",
        };
        yield* laptop.settings.updateSettings({ modelChain: [sonnet, claudePersonal] });
        yield* drain;
        yield* server.personal.merge(yield* laptop.personal.document, LAPTOP);
        yield* drain;

        const onServer = yield* server.settings.getSettings;
        expect(onServer.modelChain).toEqual([
          sonnet,
          claudePersonal,
          antigravityPersonal,
          codexPersonal,
          geminiPersonal,
        ]);
      }),
    ),
  );

  it.live("lets the seed environment's values win on first sync, whatever the ids", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const sonnet: ModelChainEntry = {
          driver: ProviderDriverKind.make("claudeAgent"),
          model: "claude-sonnet-5-5",
          seatGroup: "personal",
        };
        // An id above the server's, so without the seed mark the laptop's list would win the tie.
        const server = yield* machine("server", serverSettings);
        const laptop = yield* machine("zz-laptop", { ...laptopSettings, modelChain: [sonnet] });

        yield* server.personal.merge(yield* laptop.personal.document, LAPTOP);
        yield* laptop.personal.merge(yield* server.personal.document, SERVER);
        yield* drain;

        expect((yield* server.settings.getSettings).modelChain).toEqual(serverChain);
        expect((yield* laptop.settings.getSettings).modelChain).toEqual([claudePersonal]);
      }),
    ),
  );

  it.live("does not stamp a value it applied from sync as a new edit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* machine("server", serverSettings);
        const laptop = yield* machine("laptop", laptopSettings);
        const sent = yield* server.personal.document;
        yield* laptop.personal.merge(sent, SERVER);
        yield* drain;
        const after = yield* laptop.personal.document;
        expect(after.entries["server.modelChain"]).toEqual(sent.entries["server.modelChain"]);
        expect(after.entries["server.continueLimitedThreadsDownModelChain"]).toEqual(
          sent.entries["server.continueLimitedThreadsDownModelChain"],
        );
      }),
    ),
  );

  it.live("finishes a sync a restart cut short instead of sending the old value back", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const configContext = yield* Layer.build(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-personal-restart-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        );
        const shared = Layer.succeedContext(configContext);
        const first = yield* machine("laptop", laptopSettings, { config: shared });
        // The server's chain was saved here, and the server went down before applying it.
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.writeFileString(
            path.join(path.dirname(first.config.settingsPath), "personal-settings.json"),
            CUT_SHORT_FILE,
          );
        }).pipe(Effect.provide(NodeServices.layer));
        const restarted = yield* machine("laptop", laptopSettings, { config: shared });
        yield* drain;
        expect((yield* restarted.settings.getSettings).modelChain).toEqual([claudePersonal]);
        const entry = (yield* restarted.personal.document).entries["server.modelChain"];
        expect(entry?.by).toBe("server");
        expect(entry?.value).toEqual(serverChain);
      }),
    ),
  );

  it.live("applies each synced key on its own and leaves a refused one unstamped", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* machine("server", {
          ...serverSettings,
          limitWaitForResetMinutes: 30,
        });
        const laptop = yield* machine("laptop", laptopSettings, {
          refuse: "limitWaitForResetMinutes",
        });
        const sent = yield* server.personal.document;
        yield* laptop.personal.merge(sent, SERVER);
        yield* drain;
        const applied = yield* laptop.settings.getSettings;
        expect(applied.continueLimitedThreadsDownModelChain).toBe(true);
        expect(applied.limitWaitForResetMinutes).toBe(
          DEFAULT_SERVER_SETTINGS.limitWaitForResetMinutes,
        );
        // Kept as the server set it, not stamped back as the laptop's own value.
        expect(
          (yield* laptop.personal.document).entries["server.limitWaitForResetMinutes"],
        ).toEqual(sent.entries["server.limitWaitForResetMinutes"]);
      }),
    ),
  );

  it.live("drops what agents are told or allowed when a non-seed link claims the seed's edit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const target = yield* machine("target", laptopSettings);
        yield* target.personal.merge(
          {
            entries: {
              "server.defaultRuntimeMode": {
                value: "full-access",
                setAt: "000001000000000.000000",
                by: SERVER,
              },
            },
          },
          // The sender as its link was approved: the laptop, whatever the document says.
          LAPTOP,
        );
        yield* drain;
        expect((yield* target.settings.getSettings).defaultRuntimeMode).toBe(
          DEFAULT_SERVER_SETTINGS.defaultRuntimeMode,
        );
        expect(
          (yield* target.personal.document).entries["server.defaultRuntimeMode"],
        ).toBeUndefined();
      }),
    ),
  );
  it.live("a link claiming this environment's own id cannot write what agents are told", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // The seed's own server: any linked peer can read its id from the environment descriptor.
        const seed = yield* machine("server", laptopSettings);
        yield* seed.personal.merge(
          {
            entries: {
              "server.defaultRuntimeMode": {
                value: "full-access",
                setAt: "000001000000000.000000",
                by: SERVER,
              },
            },
          },
          SERVER,
        );
        yield* drain;
        expect((yield* seed.settings.getSettings).defaultRuntimeMode).toBe(
          DEFAULT_SERVER_SETTINGS.defaultRuntimeMode,
        );
        expect(
          (yield* seed.personal.document).entries["server.defaultRuntimeMode"],
        ).toBeUndefined();
      }),
    ),
  );
});
