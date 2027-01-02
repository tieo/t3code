import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, NodeId, RunId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type HostNodeSnapshot, ZERO_HOST_PSI } from "@t3tools/contracts/environment";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { placeDelegate } from "../peer/RemoteDelegation.ts";
import * as PullProtocol from "../peer/handoff/PullProtocol.ts";
import { chooseHost, type PlacementWorkload } from "./ClusterPlacement.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ConnectingTurns } from "./RunPlacement.ts";
import { makeHostWork, buildLocalHostNodeSnapshot } from "./ClusterSchedulerTag.ts";

const NOW_MS = 1_766_600_000_000;

const ENV_HUB = EnvironmentId.make("env-hub");
const ENV_WORKER = EnvironmentId.make("env-worker");
const ENV_OVERFLOW = EnvironmentId.make("env-overflow");
const ENV_DESKTOP = EnvironmentId.make("env-desktop");
const ENV_WORK = EnvironmentId.make("env-work");

function makeClusterNodes(desktopUiActive: boolean): Array<HostNodeSnapshot> {
  return [
    {
      environmentId: ENV_HUB,
      label: "hub",
      roles: ["hub"],
      capabilities: { gpu: "none", emulator: false, nixBuilder: false },
      seatGroups: ["personal"],
      maxConcurrentRuns: 6,
      sampledAtMs: NOW_MS,
      cores: 12,
      cpuUsedPercent: 20,
      memTotalGiB: 32,
      memAvailableGiB: 24,
      psi: ZERO_HOST_PSI,
      activeRuns: 1,
      uiActive: false,
      draining: false,
    },
    {
      environmentId: ENV_WORKER,
      label: "worker",
      roles: ["worker"],
      capabilities: { gpu: "nvidia-cuda-vulkan", emulator: true, nixBuilder: true },
      seatGroups: ["personal"],
      maxConcurrentRuns: 12,
      sampledAtMs: NOW_MS,
      cores: 24,
      cpuUsedPercent: 10,
      memTotalGiB: 64,
      memAvailableGiB: 48,
      psi: ZERO_HOST_PSI,
      activeRuns: 0,
      uiActive: false,
      draining: false,
    },
    {
      environmentId: ENV_OVERFLOW,
      label: "overflow",
      roles: ["overflow"],
      capabilities: { gpu: "none", emulator: false, nixBuilder: false },
      seatGroups: ["personal"],
      maxConcurrentRuns: 4,
      sampledAtMs: NOW_MS,
      cores: 8,
      cpuUsedPercent: 5,
      memTotalGiB: 15,
      memAvailableGiB: 11,
      psi: ZERO_HOST_PSI,
      activeRuns: 0,
      uiActive: false,
      draining: false,
    },
    {
      environmentId: ENV_DESKTOP,
      label: "desktop",
      roles: ["desktop", "overflow"],
      capabilities: { gpu: "none", emulator: false, nixBuilder: true },
      seatGroups: ["personal"],
      maxConcurrentRuns: 6,
      sampledAtMs: NOW_MS,
      cores: 12,
      cpuUsedPercent: 8,
      memTotalGiB: 32,
      memAvailableGiB: 26,
      psi: ZERO_HOST_PSI,
      activeRuns: 0,
      uiActive: desktopUiActive,
      draining: false,
    },
  ];
}

describe("ClusterScheduler Stage 3 integration", () => {
  it.effect("counts the provider reservations once across the running projection transition", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Recorded worker mix: four running turns, 21 queued and eight managed jobs.
      yield* sql`CREATE TEMP TABLE orchestration_v2_projection_runs (run_id TEXT, status TEXT, payload_json TEXT)`;
      yield* sql`CREATE TABLE IF NOT EXISTS t3_jobs (state TEXT)`;
      yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 25)
        INSERT INTO orchestration_v2_projection_runs SELECT 'run-' || i, CASE WHEN i <= 4 THEN 'running' ELSE 'queued' END, '{}' FROM n`;
      yield* sql`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 8)
        INSERT INTO t3_jobs SELECT 'running' FROM n`;
      const connecting = yield* ConnectingTurns;
      const sample = yield* makeHostWork;
      expect(yield* sample).toEqual({ activeRuns: 33, occupiedTurns: 4 });
      yield* sql`ALTER TABLE t3_jobs ADD COLUMN worker_environment_id TEXT`;
      yield* sql`INSERT INTO t3_jobs VALUES ('running', 'other-worker')`;
      yield* sql`ALTER TABLE t3_jobs ADD COLUMN capacity_json TEXT`;
      yield* sql`INSERT INTO t3_jobs VALUES ('running', NULL, '{}')`;
      connecting.add(RunId.make("run-4"));
      connecting.add(RunId.make("run-5"));
      expect(yield* sample).toEqual({ activeRuns: 33, occupiedTurns: 5 });
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='running' WHERE run_id='run-5'`;
      connecting.clear();
      expect(yield* sample).toEqual({ activeRuns: 33, occupiedTurns: 5 });
    }).pipe(
      Effect.provideService(ConnectingTurns, new Set<RunId>()),
      Effect.provide(SqlitePersistence.layerMemory),
    ),
  );

  it("places a resumed turn even at the old local limit, with no turn slots, or held under pressure", () => {
    const nodes = makeClusterNodes(true);
    const full = { ...nodes[0]!, activeRuns: 6, loadAverage: 12.9 };
    const workload = {
      kind: "resumed_thread",
      weight: "light",
      minMemGiB: 1.5,
      seatGroup: "personal",
      currentHostId: ENV_HUB,
    } as const;
    const reasons: string[] = [];
    // At the old local limit the turn still places locally; no turn-limit
    // refusal is recorded for it.
    expect(chooseHost(workload, [full], NOW_MS, (_, reason) => reasons.push(reason))).toMatchObject(
      { kind: "place", environmentId: ENV_HUB },
    );
    expect(reasons).toEqual([]);
    // The desktop host is eligible at the hub limit even while uiActive is true,
    // with zero published turn slots, and while draining under pressure.
    expect(chooseHost(workload, [{ ...nodes[3]!, availableTurnSlots: 0 }], NOW_MS)).toMatchObject({
      kind: "place",
      environmentId: ENV_DESKTOP,
    });
    // Pressure held is published as draining on the host snapshot; turns ignore it.
    expect(chooseHost(workload, [{ ...nodes[3]!, draining: true }], NOW_MS)).toMatchObject({
      kind: "place",
      environmentId: ENV_DESKTOP,
    });
    // A memory-limited worker deferred at load 15.66 on 24 cores takes turns too.
    const limited = { ...nodes[1]!, activeRuns: 54, loadAverage: 15.66, availableTurnSlots: 0 };
    for (const kind of ["new_thread", "resumed_thread", "subagent"] as const) {
      expect(chooseHost({ ...workload, kind }, [limited], NOW_MS)).toMatchObject({
        kind: "place",
        environmentId: ENV_WORKER,
      });
    }
    // Jobs are unchanged: draining still refuses them, and a non-draining host places them.
    expect(
      chooseHost({ ...workload, kind: "job" }, [{ ...limited, draining: true }], NOW_MS).kind,
    ).toBe("queue");
    expect(chooseHost({ ...workload, kind: "job" }, [limited], NOW_MS).kind).toBe("place");
  });

  it("spills 12 turns + 4 heavy jobs across the cluster with desktop eligible while uiActive and zero stalled static reservations", () => {
    const nodes = makeClusterNodes(true);
    const placements: Array<{
      readonly workload: PlacementWorkload["kind"];
      readonly host: EnvironmentId;
    }> = [];

    const applyLoad = (hostId: EnvironmentId, memGiB: number, cpuDelta: number) => {
      const idx = nodes.findIndex((node) => node.environmentId === hostId);
      if (idx === -1) return;
      const current = nodes[idx]!;
      nodes[idx] = {
        ...current,
        activeRuns: current.activeRuns + 1,
        memAvailableGiB: Math.max(0, current.memAvailableGiB - memGiB),
        cpuUsedPercent: Math.min(100, current.cpuUsedPercent + cpuDelta),
      };
    };

    // 4 heavy jobs (4 GiB each; live memAvailableGiB + PSI, no static 15 GB reservation stalls)
    for (let i = 0; i < 4; i++) {
      const decision = chooseHost(
        {
          kind: "job",
          weight: "heavy",
          minMemGiB: 4,
          seatGroup: "personal",
          currentHostId: ENV_HUB,
        },
        nodes,
        NOW_MS,
      );
      expect(decision.kind).toBe("place");
      if (decision.kind !== "place") continue;
      placements.push({ workload: "job", host: decision.environmentId });
      applyLoad(decision.environmentId, 4, 15);
    }

    // 12 turns (new_thread + subagent) spilling across worker -> overflow -> hub -> desktop
    for (let i = 0; i < 12; i++) {
      const kind = i % 2 === 0 ? "new_thread" : "subagent";
      const decision = chooseHost(
        {
          kind,
          weight: "light",
          minMemGiB: 1.5,
          seatGroup: "personal",
          currentHostId: ENV_HUB,
        },
        nodes,
        NOW_MS,
      );
      expect(decision.kind).toBe("place");
      if (decision.kind !== "place") continue;
      placements.push({ workload: kind, host: decision.environmentId });
      applyLoad(decision.environmentId, 1.5, 6);
    }

    expect(placements).toHaveLength(16);
    // Worker takes initial load and overflow receives spillover once worker warms up.
    expect(placements.some((entry) => entry.host === ENV_WORKER)).toBe(true);
    expect(placements.some((entry) => entry.host === ENV_OVERFLOW)).toBe(true);

    // Desktop is eligible while uiActive is true when it has spare capacity.
    const desktopIndex = nodes.findIndex((node) => node.environmentId === ENV_DESKTOP);
    const desktopWhileActive = { ...nodes[desktopIndex]!, uiActive: true };
    expect(desktopWhileActive.uiActive).toBe(true);
    expect(
      chooseHost(
        {
          kind: "job",
          weight: "heavy",
          minMemGiB: 4,
          seatGroup: "personal",
          currentHostId: ENV_HUB,
        },
        [desktopWhileActive],
        NOW_MS,
      ),
    ).toMatchObject({ kind: "place", environmentId: ENV_DESKTOP });
    // And it stays eligible once the user steps away (uiActive = false).
    const desktopAway = { ...nodes[desktopIndex]!, uiActive: false };
    expect(desktopAway.uiActive).toBe(false);
    expect(
      chooseHost(
        {
          kind: "job",
          weight: "heavy",
          minMemGiB: 4,
          seatGroup: "personal",
          currentHostId: ENV_HUB,
        },
        [desktopAway],
        NOW_MS,
      ),
    ).toMatchObject({ kind: "place", environmentId: ENV_DESKTOP });
  });

  it("enforces work-seat isolation and pinning across all workloads", () => {
    const nodes = makeClusterNodes(false);
    // Personal-only cluster rejects work seats outright.
    const rejected = chooseHost(
      {
        kind: "new_thread",
        weight: "light",
        minMemGiB: 1.5,
        seatGroup: "personal",
        seatId: "claudeWork",
        currentHostId: ENV_HUB,
      },
      nodes,
      NOW_MS,
    );
    expect(rejected).toEqual({
      kind: "reject",
      reason: "no_host_matching_seat_group",
    });

    // Adding a work-capable host admits the work seat exclusively there.
    const workNode: HostNodeSnapshot = {
      ...nodes[1]!,
      environmentId: ENV_WORK,
      label: "work-laptop",
      seatGroups: ["work"],
      usableProviderInstances: ["claudeWork"],
    };
    const admitted = chooseHost(
      {
        kind: "subagent",
        weight: "light",
        minMemGiB: 1.5,
        seatGroup: "personal",
        seatId: "claudeWork",
        currentHostId: ENV_HUB,
      },
      [...nodes, workNode],
      NOW_MS,
    );
    expect(admitted).toEqual({
      kind: "place",
      environmentId: ENV_WORK,
      reason: "lowest_score",
    });

    // Pinned thread stays on its pinned host even when another node is less loaded.
    const pinned = chooseHost(
      {
        kind: "resumed_thread",
        weight: "heavy",
        minMemGiB: 1.5,
        seatGroup: "personal",
        pinnedHostId: ENV_HUB,
        currentHostId: ENV_HUB,
      },
      nodes,
      NOW_MS,
    );
    expect(pinned).toEqual({
      kind: "place",
      environmentId: ENV_HUB,
      reason: "pinned_host",
    });
  });

  it.effect(
    "retries a refused delegate on another authenticated host, never an ambiguous launch",
    () =>
      Effect.gen(function* () {
        const sampledAtMs = yield* Clock.currentTimeMillis;
        const nodes = makeClusterNodes(false)
          .slice(0, 3)
          .map((node) => ({
            ...node,
            usableProviderInstances: ["claudeAgent"],
            sampledAtMs,
          }));
        const workload = {
          kind: "subagent",
          weight: "light",
          seatGroup: "personal",
          seatId: "claudeAgent",
          minMemGiB: 1.5,
          currentHostId: ENV_HUB,
        } as const;
        const taskId = NodeId.make("task:retry");
        const attempted: EnvironmentId[] = [];
        const result = yield* placeDelegate(workload, nodes, (id) => {
          attempted.push(id);
          return id === ENV_WORKER
            ? Effect.fail(
                new OrchestratorMcpFailure({
                  code: "provider_unavailable",
                  message: "seat expired",
                }),
              )
            : Effect.succeed({ taskId });
        });
        expect(attempted).toEqual([ENV_WORKER, ENV_OVERFLOW]);
        expect(result).toEqual({ taskId });
        attempted.length = 0;
        const lost = yield* Effect.result(
          placeDelegate(workload, nodes, (id) => {
            attempted.push(id);
            return Effect.fail(
              new OrchestratorMcpFailure({ code: "orchestration_error", message: "lost reply" }),
            );
          }),
        );
        expect(lost._tag).toBe("Failure");
        expect(attempted).toEqual([ENV_WORKER]);
        const blocked = yield* Effect.result(
          placeDelegate(
            workload,
            nodes.map((node) =>
              node.environmentId === ENV_HUB
                ? { ...node, usableProviderInstances: [] }
                : { ...node, draining: true },
            ),
            () => Effect.die("No host may start this task"),
          ),
        );
        expect(blocked._tag).toBe("Failure");
      }),
  );

  it("refuses to place a thread on a host whose provider seats are signed out", () => {
    const signedOutOverflow: HostNodeSnapshot = {
      ...makeClusterNodes(false)[2]!,
      label: "tv",
      roles: ["worker"],
      cpuUsedPercent: 1,
      memTotalGiB: 64,
      memAvailableGiB: 58,
      usableProviders: [],
    };
    const signedInHub: HostNodeSnapshot = {
      ...makeClusterNodes(false)[0]!,
      cpuUsedPercent: 60,
      usableProviders: ["claudeAgent", "codex"],
      usableProviderInstances: ["claudeAgent", "codex"],
    };

    const delegated = {
      kind: "subagent",
      weight: "light",
      minMemGiB: 1.5,
      seatGroup: "personal",
      provider: "claudeAgent",
      seatId: "claudeAgent",
    } as const;
    const otherSeat = {
      ...signedOutOverflow,
      usableProviders: ["claudeAgent", "other"],
      usableProviderInstances: ["other"],
    };
    expect(chooseHost(delegated, [otherSeat, signedInHub], NOW_MS)).toMatchObject({
      kind: "place",
      environmentId: ENV_HUB,
    });
    expect(chooseHost({ ...delegated, seatId: "other" }, [otherSeat], NOW_MS)).toMatchObject({
      kind: "place",
      environmentId: ENV_OVERFLOW,
    });

    // Even though tv has the lowest load and matching seatGroup, it has no signed-in Claude seat.
    const placed = chooseHost(
      {
        kind: "new_thread",
        weight: "light",
        minMemGiB: 1.5,
        seatGroup: "personal",
        provider: "claudeAgent",
        seatId: "claudeAgent",
        currentHostId: ENV_HUB,
      },
      [signedOutOverflow, signedInHub],
      NOW_MS,
    );
    expect(placed).toEqual({
      kind: "place",
      environmentId: ENV_HUB,
      reason: "stay_local_best",
    });

    // When no host reports an authenticated seat for the requested provider, reject instead of placing on a signed-out host.
    const rejected = chooseHost(
      {
        kind: "new_thread",
        weight: "light",
        minMemGiB: 1.5,
        seatGroup: "personal",
        provider: "codex",
        seatId: "codex",
        currentHostId: ENV_HUB,
      },
      [
        signedOutOverflow,
        {
          ...signedInHub,
          usableProviders: ["claudeAgent"],
          usableProviderInstances: ["claudeAgent"],
        },
      ],
      NOW_MS,
    );
    expect(rejected).toEqual({
      kind: "reject",
      reason: "no_host_with_authenticated_provider",
    });

    // Legacy peers omitting usableProviders are also fail-closed when a provider is required.
    const legacyPeerRejected = chooseHost(
      {
        kind: "new_thread",
        weight: "light",
        minMemGiB: 1.5,
        seatGroup: "personal",
        provider: "claudeAgent",
      },
      [makeClusterNodes(false)[1]!],
      NOW_MS,
    );
    expect(legacyPeerRejected).toEqual({
      kind: "reject",
      reason: "no_host_with_authenticated_provider",
    });

    // buildLocalHostNodeSnapshot includes only enabled, installed, healthy/authenticated providers.
    const snapshot = buildLocalHostNodeSnapshot({
      environmentId: ENV_OVERFLOW,
      label: "tv",
      settings: {
        hostRoles: ["overflow"],
        hostCapabilities: { gpu: "none", emulator: false, nixBuilder: false },
        hostSeatGroups: ["personal"],
        hostMaxConcurrentRuns: null,
        providerInstances: {},
        balanceLightHostLabels: [],
        balanceHeavyHostLabels: [],
        balanceOverflowHostLabels: [],
      },
      resources: {
        sampledAt: NOW_MS,
        cpuCount: 8,
        cpuUtilization: 0.1,
        totalMemoryBytes: 16 * 1024 ** 3,
        availableMemoryBytes: 12 * 1024 ** 3,
      },
      activeRuns: 0,
      draining: false,
      providers: [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "error",
          auth: { status: "unauthenticated" },
        },
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          status: "warning",
          auth: { status: "unauthenticated" },
        },
        {
          instanceId: ProviderInstanceId.make("antigravity"),
          driver: ProviderDriverKind.make("antigravity"),
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
        },
        {
          instanceId: ProviderInstanceId.make("muse"),
          driver: ProviderDriverKind.make("muse"),
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "unknown" },
        },
        {
          instanceId: ProviderInstanceId.make("muse-broken"),
          driver: ProviderDriverKind.make("muse"),
          enabled: true,
          installed: true,
          status: "warning",
          auth: { status: "unknown" },
        },
      ],
    });
    expect(snapshot.usableProviders).toEqual(["antigravity"]);
    expect(snapshot.usableProviderInstances).toEqual(["antigravity"]);
    expect(snapshot.unknownProviderSeats).toEqual(["muse", "muse-broken"]);
    expect(
      chooseHost(
        {
          kind: "resumed_thread",
          weight: "light",
          seatId: "muse",
          provider: "muse",
          seatGroup: "personal",
          minMemGiB: 1.5,
        },
        [snapshot],
        NOW_MS,
      ),
    ).toEqual({ kind: "reject", reason: "provider_auth_unknown" });
  });

  it("advertises exactly the declared seat groups, whatever seats are signed in", () => {
    const resources = {
      sampledAt: NOW_MS,
      cpuCount: 8,
      cpuUtilization: 0.1,
      totalMemoryBytes: 16 * 1024 ** 3,
      availableMemoryBytes: 12 * 1024 ** 3,
    };
    const undeclared = buildLocalHostNodeSnapshot({
      environmentId: ENV_OVERFLOW,
      label: "undeclared",
      settings: {
        hostRoles: ["worker"],
        hostCapabilities: { gpu: "none", emulator: false, nixBuilder: false },
        hostSeatGroups: [],
        hostMaxConcurrentRuns: null,
        providerInstances: {},
        balanceLightHostLabels: [],
        balanceHeavyHostLabels: [],
        balanceOverflowHostLabels: [],
      },
      resources,
      activeRuns: 0,
      draining: false,
      providers: [],
    });
    expect(undeclared.seatGroups).toEqual([]);
    const workHost = buildLocalHostNodeSnapshot({
      environmentId: ENV_OVERFLOW,
      label: "laptop",
      settings: {
        hostRoles: ["worker"],
        hostCapabilities: { gpu: "none", emulator: false, nixBuilder: false },
        hostSeatGroups: ["personal"],
        hostMaxConcurrentRuns: null,
        providerInstances: {
          claudeAgent: { seatGroup: "work" },
        } as never,
        balanceLightHostLabels: [],
        balanceHeavyHostLabels: [],
        balanceOverflowHostLabels: [],
      },
      resources,
      activeRuns: 0,
      draining: false,
      providers: [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
        },
      ],
    });
    // Declared personal plus a usable work-configured seat: declared groups stand.
    expect(workHost.seatGroups).toEqual(["personal"]);
    expect(workHost.usableProviderInstances).toEqual(["claudeAgent"]);
  });

  it.effect(
    "streams a 100 MB synthetic transcript in <= 4 MB NDJSON chunks directly to disk with bounded RSS",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-stream-" });
        const destPath = path.join(tmpDir, "transcript.ndjson");

        // 1,024 messages x ~100 KB each ≈ 102.4 MB (> MAX_HANDOFF_INLINE_BYTES = 16 MB).
        const totalMessages = 1024;
        const payloadPad = "x".repeat(100 * 1024);
        const makeRecord = (index: number) => ({
          role: index % 2 === 0 ? "user" : "assistant",
          text: `msg-${index}:${payloadPad}`,
          createdAt: "2026-12-25T13:00:00.000Z",
        });

        let maxChunkBytesSeen = 0;
        const rssBefore = process.memoryUsage().rss;

        const result = yield* PullProtocol.streamNdjsonChunksToFile({
          destinationPath: destPath,
          fetchChunk: (cursor) =>
            Effect.sync(() => {
              const parts: Array<Buffer> = [];
              let bytes = 0;
              let index = cursor;
              while (index < totalMessages) {
                const line = Buffer.from(JSON.stringify(makeRecord(index)) + "\n", "utf8");
                if (
                  bytes + line.length > PullProtocol.MAX_HANDOFF_CHUNK_BYTES &&
                  parts.length > 0
                ) {
                  break;
                }
                parts.push(line);
                bytes += line.length;
                index += 1;
              }
              const chunk = Buffer.concat(parts, bytes);
              if (chunk.length > maxChunkBytesSeen) maxChunkBytesSeen = chunk.length;
              const done = index >= totalMessages;
              return {
                nextCursor: done ? null : index,
                done,
                bytes: chunk,
              };
            }),
        });

        expect(result.totalBytes).toBeGreaterThan(100 * 1024 * 1024);
        expect(result.chunkCount).toBeGreaterThan(25);
        expect(maxChunkBytesSeen).toBeLessThanOrEqual(PullProtocol.MAX_HANDOFF_CHUNK_BYTES);

        // Verify line-by-line disk read recovers every message without loading the file into RAM.
        let verifiedLines = 0;
        let firstPrefix = "";
        let lastPrefix = "";
        const readSummary = yield* PullProtocol.readNdjsonFileLines(destPath, (line, index) => {
          const parsed = JSON.parse(line) as { readonly text: string };
          if (index === 0) firstPrefix = parsed.text.slice(0, 10);
          if (index === totalMessages - 1) lastPrefix = parsed.text.slice(0, 12);
          verifiedLines += 1;
        });

        const rssAfter = process.memoryUsage().rss;
        const rssDeltaMb = (rssAfter - rssBefore) / (1024 * 1024);

        expect(readSummary.lineCount).toBe(totalMessages);
        expect(verifiedLines).toBe(totalMessages);
        expect(firstPrefix).toBe("msg-0:xxxx");
        expect(lastPrefix).toBe("msg-1023:xxx");
        expect(rssDeltaMb).toBeLessThan(256);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
