import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  HOST_NODE_ROLES,
  HOST_SEAT_GROUPS,
  type HostNodeGpuCapability,
  type HostNodeRole,
  type HostNodeSnapshot,
  type HostSeatGroup,
} from "@t3tools/contracts/environment";
import * as fc from "fast-check";

import {
  HYSTERESIS_THRESHOLD,
  MAX_MEMORY_FULL_PSI,
  MAX_SNAPSHOT_AGE_MS,
  MIN_HEADROOM_MEM_GIB,
  WARM_LOCALITY_BONUS,
  chooseHost,
  effectiveSeatGroup,
  placementSeatGroup,
  matchesCapabilities,
  scoreNode,
  type PlacementRequiredCapabilities,
  type PlacementWorkload,
  type PlacementWorkloadKind,
  type PlacementWorkloadWeight,
} from "./ClusterPlacement.ts";

const NOW_MS = 1_750_000_000_000;

const arbRole: fc.Arbitrary<HostNodeRole> = fc.constantFrom(...HOST_NODE_ROLES);
const arbGpu: fc.Arbitrary<HostNodeGpuCapability> = fc.constantFrom("none", "nvidia-cuda-vulkan");
const arbSeatGroup: fc.Arbitrary<HostSeatGroup> = fc.constantFrom(...HOST_SEAT_GROUPS);
const arbWeight: fc.Arbitrary<PlacementWorkloadWeight> = fc.constantFrom("light", "heavy");
const arbKind: fc.Arbitrary<PlacementWorkloadKind> = fc.constantFrom(
  "new_thread",
  "resumed_thread",
  "subagent",
  "job",
  "user_local_interactive",
);

const arbPsiMetric = fc.record({
  some10: fc.double({ min: 0, max: 100, noNaN: true }),
  full10: fc.double({ min: 0, max: 30, noNaN: true }),
});

function arbNodeWithId(id: string): fc.Arbitrary<HostNodeSnapshot> {
  return fc
    .record({
      roles: fc.uniqueArray(arbRole, { minLength: 1, maxLength: 3 }),
      capabilities: fc.record({
        gpu: arbGpu,
        emulator: fc.boolean(),
        nixBuilder: fc.boolean(),
      }),
      seatGroups: fc.uniqueArray(arbSeatGroup, { minLength: 1, maxLength: 2 }),
      cores: fc.integer({ min: 2, max: 64 }),
      maxConcurrentRuns: fc.integer({ min: 1, max: 32 }),
      ageMs: fc.integer({ min: 0, max: 60_000 }),
      cpuUsedPercent: fc.double({ min: 0, max: 100, noNaN: true }),
      memTotalGiB: fc.double({ min: 2, max: 128, noNaN: true }),
      memAvailableRatio: fc.double({ min: 0, max: 1, noNaN: true }),
      psi: fc.record({
        cpu: arbPsiMetric,
        memory: arbPsiMetric,
        io: arbPsiMetric,
      }),
      activeRuns: fc.integer({ min: 0, max: 20 }),
      uiActive: fc.boolean(),
      draining: fc.boolean(),
    })
    .map((raw) => ({
      environmentId: EnvironmentId.make(id),
      roles: raw.roles,
      capabilities: raw.capabilities,
      seatGroups: raw.seatGroups,
      usableProviderInstances: ["claudePersonal", "claudeWork", "seat-corp-1"],
      maxConcurrentRuns: raw.maxConcurrentRuns,
      sampledAtMs: NOW_MS - raw.ageMs,
      cores: raw.cores,
      cpuUsedPercent: raw.cpuUsedPercent,
      memTotalGiB: raw.memTotalGiB,
      memAvailableGiB: raw.memTotalGiB * raw.memAvailableRatio,
      psi: raw.psi,
      activeRuns: raw.activeRuns,
      uiActive: raw.uiActive,
      draining: raw.draining,
    }));
}

const arbCluster = fc
  .integer({ min: 1, max: 6 })
  .chain((count) =>
    fc.tuple(...Array.from({ length: count }, (_, idx) => arbNodeWithId(`host-${idx}`))),
  );

const arbCapabilities: fc.Arbitrary<PlacementRequiredCapabilities> = fc.record(
  {
    gpu: fc.constantFrom<boolean | HostNodeGpuCapability | undefined>(
      undefined,
      false,
      true,
      "none",
      "nvidia-cuda-vulkan",
    ),
    emulator: fc.option(fc.boolean(), { nil: undefined }),
    nixBuilder: fc.option(fc.boolean(), { nil: undefined }),
  },
  { requiredKeys: [] },
);

const arbWorkload: fc.Arbitrary<PlacementWorkload> = fc.record({
  kind: arbKind,
  weight: arbWeight,
  minMemGiB: fc.double({ min: 0, max: 32, noNaN: true }),
  seatGroup: arbSeatGroup,
  seatId: fc.constantFrom<string | undefined>(
    undefined,
    "claudePersonal",
    "claudeWork",
    "seat-corp-1",
  ),
  requiredCapabilities: fc.option(arbCapabilities, { nil: undefined }),
});

function makeHealthyNode(id: string, overrides: Partial<HostNodeSnapshot> = {}): HostNodeSnapshot {
  return {
    environmentId: EnvironmentId.make(id),
    roles: ["worker"],
    capabilities: { gpu: "none", emulator: false, nixBuilder: false },
    seatGroups: ["personal"],
    maxConcurrentRuns: 8,
    sampledAtMs: NOW_MS - 1_000,
    cores: 16,
    cpuUsedPercent: 10,
    memTotalGiB: 64,
    memAvailableGiB: 48,
    psi: {
      cpu: { some10: 0, full10: 0 },
      memory: { some10: 0, full10: 0 },
      io: { some10: 0, full10: 0 },
    },
    activeRuns: 0,
    uiActive: false,
    draining: false,
    ...overrides,
  };
}

describe("ClusterPlacement.chooseHost property tests", () => {
  it("places personal work by declared groups only, never by signed-in seats", () => {
    const workload: PlacementWorkload = {
      kind: "resumed_thread",
      weight: "light",
      minMemGiB: 1.5,
      seatGroup: "personal",
      provider: "claudeAgent",
      seatId: "claudeAgent",
    };
    // Declared work-only (the employer laptop shape): no personal thread, even
    // though it also holds a usable personal seat.
    const laptopLike = makeHealthyNode("laptop", {
      seatGroups: ["work"],
      usableProviders: ["claudeAgent"],
      usableProviderInstances: ["claudeAgent", "claudeWork"],
    });
    // Declared personal with a usable work seat: personal still places there;
    // signed-in seats never narrow declared eligibility.
    const mixedDeclared = makeHealthyNode("mixed", {
      seatGroups: ["work", "personal"],
      usableProviders: ["claudeAgent"],
      usableProviderInstances: ["claudeAgent", "claudeWork"],
    });
    const refused: Record<string, string> = {};
    const placedMixed = chooseHost(workload, [laptopLike, mixedDeclared], NOW_MS, (id, reason) => {
      refused[id] = reason;
    });
    expect(placedMixed).toMatchObject({
      kind: "place",
      environmentId: mixedDeclared.environmentId,
    });
    expect(refused[laptopLike.environmentId]).toBe("seat_group_isolated");
    const personalOnly = makeHealthyNode("personal-host", {
      usableProviders: ["claudeAgent"],
      usableProviderInstances: ["claudeAgent"],
    });
    const placed = chooseHost(workload, [laptopLike, personalOnly], NOW_MS, (id, reason) => {
      refused[id] = reason;
    });
    expect(placed).toEqual({
      kind: "place",
      environmentId: personalOnly.environmentId,
      reason: "lowest_score",
    });
    if (placed.kind === "place") {
      expect(placed.environmentId).toBe(personalOnly.environmentId);
    }
  });

  it("never places on a caller-excluded host, and rejects when all are excluded", () => {
    const workload: PlacementWorkload = {
      kind: "job",
      weight: "heavy",
      minMemGiB: 4,
      seatGroup: "personal",
    };
    const busy = makeHealthyNode("busy-host", { cpuUsedPercent: 5, memAvailableGiB: 30 });
    const idle = makeHealthyNode("idle-host", { cpuUsedPercent: 0, memAvailableGiB: 40 });
    const refused: Record<string, string> = {};
    const placed = chooseHost(
      { ...workload, excludedHostIds: [idle.environmentId] },
      [busy, idle],
      NOW_MS,
      (id, reason) => {
        refused[id] = reason;
      },
    );
    expect(placed).toMatchObject({ kind: "place", environmentId: busy.environmentId });
    expect(refused[idle.environmentId]).toBe("excluded_by_caller");
    const rejected = chooseHost(
      { ...workload, excludedHostIds: [busy.environmentId, idle.environmentId] },
      [busy, idle],
      NOW_MS,
    );
    expect(rejected).toEqual({ kind: "reject", reason: "no_eligible_host" });
  });

  it("treats an unconfigured seat group as unknown, not personal", () => {
    expect(placementSeatGroup(undefined, "claudeAgent")).toBeUndefined();
    expect(placementSeatGroup("personal", "claudeAgent")).toBe("personal");
    expect(placementSeatGroup(undefined, "claudeWork")).toBe("work");
    expect(placementSeatGroup("work", "claudeAgent")).toBe("work");
  });

  it("enforces work-seat isolation so work seats never land on private hosts", () => {
    fc.assert(
      fc.property(
        arbCluster,
        arbWorkload,
        fc.constantFrom<Pick<PlacementWorkload, "seatGroup" | "seatId" | "workSeatIds">>(
          { seatGroup: "work", seatId: undefined, workSeatIds: undefined },
          { seatGroup: "personal", seatId: "claudeWork", workSeatIds: undefined },
          { seatGroup: "personal", seatId: "seat-corp-1", workSeatIds: ["seat-corp-1"] },
          { seatGroup: "work", seatId: "claudeWork", workSeatIds: undefined },
        ),
        (nodes, baseWorkload, workIdentity) => {
          const workload: PlacementWorkload = {
            ...baseWorkload,
            seatGroup: workIdentity.seatGroup,
            seatId: workIdentity.seatId,
            workSeatIds: workIdentity.workSeatIds,
          };
          expect(effectiveSeatGroup(workload)).toBe("work");

          const decision = chooseHost(workload, nodes, NOW_MS);
          if (decision.kind === "place") {
            const chosen = nodes.find((n) => n.environmentId === decision.environmentId);
            expect(chosen).toBeDefined();
            expect(chosen!.seatGroups).toContain("work");
          } else if (nodes.every((n) => !n.seatGroups.includes("work"))) {
            expect(decision.kind).toBe("reject");
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("places non-interactive workloads on a desktop host with uiActive true and spare capacity", () => {
    const desktop = makeHealthyNode("desktop-1", {
      roles: ["desktop"],
      uiActive: true,
      availableTurnSlots: 2,
    });
    for (const kind of ["new_thread", "resumed_thread", "subagent", "job"] as const) {
      expect(
        chooseHost(
          {
            kind,
            weight: kind === "job" ? "heavy" : "light",
            minMemGiB: 2,
            seatGroup: "personal",
          },
          [desktop],
          NOW_MS,
        ),
      ).toEqual({
        kind: "place",
        environmentId: desktop.environmentId,
        reason: "lowest_score",
      });
    }
  });

  it("places a turn on a desktop host with no turn slots left or held under pressure", () => {
    const workload: PlacementWorkload = {
      kind: "new_thread",
      weight: "light",
      minMemGiB: 2,
      seatGroup: "personal",
    };
    const noSlots = makeHealthyNode("desktop-no-slots", {
      roles: ["desktop"],
      uiActive: true,
      availableTurnSlots: 0,
    });
    expect(chooseHost(workload, [noSlots], NOW_MS)).toMatchObject({
      kind: "place",
      environmentId: noSlots.environmentId,
    });
    // Pressure held is published as draining on the host snapshot; turns ignore it.
    const held = makeHealthyNode("desktop-held", {
      roles: ["desktop"],
      uiActive: true,
      draining: true,
    });
    expect(chooseHost(workload, [held], NOW_MS)).toMatchObject({
      kind: "place",
      environmentId: held.environmentId,
    });
    const worker = makeHealthyNode("worker-1");
    expect(chooseHost(workload, [noSlots, held, worker], NOW_MS).kind).toBe("place");
  });

  it("allows user_local_interactive workloads on an active desktop host", () => {
    const desktop = makeHealthyNode("desktop-1", {
      roles: ["desktop"],
      uiActive: true,
    });
    const remoteDecision = chooseHost(
      {
        kind: "job",
        weight: "heavy",
        minMemGiB: 2,
        seatGroup: "personal",
      },
      [desktop],
      NOW_MS,
    );
    expect(remoteDecision).toEqual({
      kind: "place",
      environmentId: desktop.environmentId,
      reason: "lowest_score",
    });

    const localDecision = chooseHost(
      {
        kind: "user_local_interactive",
        weight: "light",
        minMemGiB: 2,
        seatGroup: "personal",
      },
      [desktop],
      NOW_MS,
    );
    expect(localDecision).toEqual({
      kind: "place",
      environmentId: desktop.environmentId,
      reason: "lowest_score",
    });
  });

  it("enforces required capabilities (gpu, emulator, nixBuilder) on every placement", () => {
    fc.assert(
      fc.property(arbCluster, arbWorkload, (nodes, workload) => {
        const decision = chooseHost(workload, nodes, NOW_MS);
        if (decision.kind === "place") {
          const chosen = nodes.find((n) => n.environmentId === decision.environmentId);
          expect(chosen).toBeDefined();
          expect(matchesCapabilities(chosen!, workload.requiredCapabilities)).toBe(true);
        } else if (nodes.every((n) => !matchesCapabilities(n, workload.requiredCapabilities))) {
          expect(decision.kind).toBe("reject");
        }
      }),
      { numRuns: 300 },
    );
  });

  it("enforces hard health and headroom admission filters on every placement", () => {
    fc.assert(
      fc.property(arbCluster, arbWorkload, (nodes, workload) => {
        const decision = chooseHost(workload, nodes, NOW_MS);
        if (decision.kind === "place") {
          const chosen = nodes.find((n) => n.environmentId === decision.environmentId);
          expect(chosen).toBeDefined();
          // Draining refuses jobs and remote delegate launches; local turn
          // starts may place on a draining host.
          if (workload.kind === "job" || workload.kind === "subagent")
            expect(chosen!.draining).toBe(false);
          expect(NOW_MS - chosen!.sampledAtMs).toBeLessThanOrEqual(MAX_SNAPSHOT_AGE_MS);
          expect(chosen!.psi.memory.full10).toBeLessThan(MAX_MEMORY_FULL_PSI);
          expect(chosen!.memAvailableGiB).toBeGreaterThanOrEqual(
            Math.max(workload.minMemGiB, MIN_HEADROOM_MEM_GIB),
          );
        }
      }),
      { numRuns: 300 },
    );
  });

  it("enforces pinning: never places elsewhere, rejects unknown pins, queues busy pins", () => {
    fc.assert(
      fc.property(
        arbCluster,
        arbWorkload,
        fc.integer({ min: 0, max: 7 }),
        (nodes, baseWorkload, pinIndex) => {
          const pinnedHostId = EnvironmentId.make(`host-${pinIndex}`);
          const workload: PlacementWorkload = { ...baseWorkload, pinnedHostId };
          const decision = chooseHost(workload, nodes, NOW_MS);

          if (decision.kind === "place") {
            expect(decision.environmentId).toBe(pinnedHostId);
          } else {
            const pinned = nodes.find((n) => n.environmentId === pinnedHostId);
            if (pinned === undefined) {
              expect(decision.kind).toBe("reject");
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("enforces hysteresis and warm locality bonus for resumed threads", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 100, noNaN: true }),
        fc.double({ min: 0, max: 100, noNaN: true }),
        fc.integer({ min: 0, max: 16 }),
        fc.integer({ min: 0, max: 16 }),
        fc.double({ min: 0, max: 20, noNaN: true }),
        fc.double({ min: 0, max: 20, noNaN: true }),
        (currCpu, otherCpu, currRuns, otherRuns, currMemSomePsi, otherMemSomePsi) => {
          const currentHost = makeHealthyNode("host-current", {
            roles: ["worker"],
            cpuUsedPercent: currCpu,
            activeRuns: currRuns,
            psi: {
              cpu: { some10: 0, full10: 0 },
              memory: { some10: currMemSomePsi, full10: 0 },
              io: { some10: 0, full10: 0 },
            },
          });
          const otherHost = makeHealthyNode("host-other", {
            roles: ["worker"],
            cpuUsedPercent: otherCpu,
            activeRuns: otherRuns,
            psi: {
              cpu: { some10: 0, full10: 0 },
              memory: { some10: otherMemSomePsi, full10: 0 },
              io: { some10: 0, full10: 0 },
            },
          });

          const workload: PlacementWorkload = {
            kind: "resumed_thread",
            weight: "light",
            minMemGiB: 2,
            seatGroup: "personal",
            currentHostId: currentHost.environmentId,
          };

          const currentScore = scoreNode(currentHost, workload);
          const otherScore = scoreNode(otherHost, workload);
          const withoutLocalityScore = scoreNode(currentHost, {
            ...workload,
            kind: "new_thread",
          });
          expect(withoutLocalityScore - currentScore).toBeCloseTo(WARM_LOCALITY_BONUS, 6);

          const decision = chooseHost(workload, [currentHost, otherHost], NOW_MS);
          expect(decision.kind).toBe("place");
          if (decision.kind === "place") {
            const improvement = currentScore - otherScore;
            if (improvement < HYSTERESIS_THRESHOLD) {
              expect(decision.environmentId).toBe(currentHost.environmentId);
            } else {
              expect(decision.environmentId).toBe(otherHost.environmentId);
            }
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("is deterministic and invariant to input node ordering", () => {
    fc.assert(
      fc.property(arbCluster, arbWorkload, (nodes, workload) => {
        const reversed = [...nodes].toReversed();
        expect(chooseHost(workload, nodes, NOW_MS)).toEqual(chooseHost(workload, reversed, NOW_MS));
      }),
      { numRuns: 200 },
    );
  });
});
