// The names he already knows, for the digest's context judge: this machine and the machines linked
// to it, his projects, the sessions he has open, and the providers' display names. A card that uses
// one of them is not unclear to him, so the judge must not flag it.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

const MAX_NAMES = 300;
const MAX_NAME_LENGTH = 60;
/** Sessions whose titles are listed: the most recently touched open ones. */
const MAX_THREAD_TITLES = 150;

export class DigestKnownNames extends Context.Service<
  DigestKnownNames,
  { readonly names: Effect.Effect<ReadonlyArray<string>> }
>()("t3/infoItems/DigestKnownNames") {}

/** One list: trimmed, cut, without repeats, in the order given, and at most MAX_NAMES long. */
export function collectKnownNames(groups: ReadonlyArray<ReadonlyArray<string>>): Array<string> {
  const seen = new Set<string>();
  const names: Array<string> = [];
  for (const raw of groups.flat()) {
    const name = raw.trim().slice(0, MAX_NAME_LENGTH);
    if (name === "" || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    names.push(name);
    if (names.length >= MAX_NAMES) break;
  }
  return names;
}

export const layer = Layer.effect(
  DigestKnownNames,
  Effect.gen(function* () {
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const peers = yield* PeerLinks.PeerLinks;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const registry = yield* ProviderRegistry.ProviderRegistry;
    // A source that cannot answer leaves its names out: the list only spares the judge a flag,
    // so the failure is logged and the others still count.
    const orNone = <E>(source: string, effect: Effect.Effect<ReadonlyArray<string>, E>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("digest known names source failed", { source, cause }).pipe(
            Effect.as([] as ReadonlyArray<string>),
          ),
        ),
      );
    const names = Effect.gen(function* () {
      const [environments, projectTitles, providerNames, threadTitles] = yield* Effect.all(
        [
          orNone(
            "environments",
            Effect.gen(function* () {
              const here = (yield* environment.getDescriptor).label;
              const linked = yield* peers.names;
              return [here, ...linked.map((link) => link.label)];
            }),
          ),
          orNone(
            "projects",
            projects.list().pipe(Effect.map((rows) => rows.map((row) => row.title))),
          ),
          orNone(
            "providers",
            registry.getProviders.pipe(
              Effect.map((providers) =>
                providers.map((provider) => provider.displayName ?? String(provider.instanceId)),
              ),
            ),
          ),
          orNone(
            "threads",
            projections.getShellSnapshot().pipe(
              Effect.map((snapshot) =>
                snapshot.threads
                  .filter((thread) => thread.archivedAt == null && thread.deletedAt == null)
                  .toSorted((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
                  .slice(0, MAX_THREAD_TITLES)
                  .map((thread) => thread.title),
              ),
            ),
          ),
        ],
        { concurrency: "unbounded" },
      );
      return collectKnownNames([environments, projectTitles, providerNames, threadTitles]);
    });
    return { names };
  }),
);
