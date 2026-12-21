// oxlint-disable effecttsgo/node-builtin-import -- Synchronous journal writes and digest checks serialize the claim gate with local socket requests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}$/));
const owner = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const Lease = Schema.Struct({
  owner,
  currentSha: sha,
  targetSha: sha,
  leaseId: Schema.String,
  ttlMs: Schema.Int,
  expiresAt: Schema.Int,
  phase: Schema.Literals(["holding", "committed", "cancelled", "resumed", "expired"]),
});
type Lease = typeof Lease.Type;
const decodeLease = Schema.decodeUnknownSync(Schema.fromJsonString(Lease));
const command = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        op: Schema.Literal("prepare"),
        ownerToken: owner,
        currentSha: sha,
        targetSha: sha,
        ttlMs: Schema.Int.check(Schema.isBetween({ minimum: 1000, maximum: 600000 })),
      }),
      Schema.Struct({ op: Schema.Literal("status"), ownerToken: owner }),
      Schema.Struct({ op: Schema.Literal("commit"), ownerToken: owner, leaseId: Schema.String }),
      Schema.Struct({
        op: Schema.Literals(["cancel", "resume"]),
        ownerToken: owner,
        leaseId: Schema.String,
        servingSha: sha,
      }),
    ]),
  ),
);
const validSha = Schema.is(sha);

export const Admission = Context.Reference<ReturnType<typeof makeAdmission> | null>(
  "t3/UpdateAdmission",
  { defaultValue: () => null },
);

export function makeAdmission(
  stateDir: string,
  servingSha: string,
  activeWork: () => number,
  now = Date.now,
) {
  if (!validSha(servingSha)) throw new Error("Missing exact server revision");
  const dir = NodePath.join(stateDir, "admission");
  NodeFS.mkdirSync(dir, { mode: 0o700, recursive: true });
  const stat = NodeFS.lstatSync(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.())
    throw new Error("Unsafe admission directory");
  const file = NodePath.join(dir, "lease.json");
  const socketPath = NodePath.join(dir, "control.sock");
  let lease: Lease | undefined = NodeFS.existsSync(file)
    ? decodeLease(NodeFS.readFileSync(file, "utf8"))
    : undefined;
  let claims = 0;
  let calls = 0;
  // The single server owner serializes the journal transition with the in-process claim gate.
  function persist(next: Lease) {
    const tmp = file + ".new";
    NodeFS.rmSync(tmp, { force: true });
    NodeFS.writeFileSync(tmp, JSON.stringify(next), { flag: "wx", mode: 0o600, flush: true });
    NodeFS.renameSync(tmp, file);
    lease = next;
    const fd = NodeFS.openSync(dir, "r");
    try {
      NodeFS.fsyncSync(fd);
    } finally {
      NodeFS.closeSync(fd);
    }
  }
  function held() {
    return lease?.phase === "committed" || (lease?.phase === "holding" && now() < lease.expiresAt);
  }
  function handle(line: string) {
    const request = command(line);
    const digest = NodeCrypto.createHash("sha256").update(request.ownerToken).digest("hex");
    if (lease?.phase === "holding" && now() >= lease.expiresAt)
      persist({ ...lease, phase: "expired" });
    if (request.op === "prepare") {
      if (lease?.owner === digest) {
        if (
          request.currentSha !== lease.currentSha ||
          request.targetSha !== lease.targetSha ||
          request.ttlMs !== lease.ttlMs
        )
          throw new Error("Conflicting prepare");
      } else {
        if (held() || request.currentSha !== servingSha || request.targetSha === servingSha)
          throw new Error("Cannot prepare");
        persist({
          owner: digest,
          leaseId: NodeCrypto.randomUUID(),
          currentSha: servingSha,
          targetSha: request.targetSha,
          expiresAt: now() + request.ttlMs,
          ttlMs: request.ttlMs,
          phase: "holding",
        });
      }
    }
    if (
      !lease ||
      lease.owner !== digest ||
      ("leaseId" in request && lease.leaseId !== request.leaseId)
    )
      throw new Error("Unknown lease");
    const active = claims + calls + activeWork();
    if (request.op === "commit") {
      if (
        servingSha !== lease.currentSha ||
        (lease.phase !== "committed" && (lease.phase !== "holding" || !held() || active !== 0))
      )
        throw new Error("Cannot commit");
      if (lease.phase !== "committed") persist({ ...lease, phase: "committed" });
    }
    if (request.op === "cancel" || request.op === "resume") {
      const resume = request.op === "resume";
      const phase = resume ? "resumed" : "cancelled";
      if (
        request.servingSha !== servingSha ||
        servingSha !== (resume ? lease.targetSha : lease.currentSha) ||
        !(
          lease.phase === phase ||
          lease.phase === "committed" ||
          (!resume && lease.phase === "holding")
        )
      )
        throw new Error("Cannot release");
      if (lease.phase !== phase) persist({ ...lease, phase });
    }
    const { leaseId, currentSha, targetSha, expiresAt, phase } = lease;
    return {
      ok: true,
      leaseId,
      currentSha,
      targetSha,
      servingSha,
      expiresAt,
      active,
      state: phase === "holding" ? (active === 0 ? "idle" : "draining") : phase,
    };
  }
  function listen() {
    NodeFS.rmSync(socketPath, { force: true });
    const sockets = new Set<NodeNet.Socket>();
    const server = NodeNet.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      // oxlint-disable-next-line effecttsgo/global-timers -- Bound the entire socket lifetime even when a client trickles bytes.
      const timer = setTimeout(() => socket.destroy(), 5000);
      socket.once("close", () => clearTimeout(timer));
      let input = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        if (input.length + chunk.length > 4096) {
          socket.destroy();
          return;
        }
        input = Buffer.concat([input, chunk]);
        if (!input.includes(10)) return;
        socket.pause();
        try {
          if (input.indexOf(10) !== input.length - 1) throw new Error("Invalid framing");
          socket.end(
            JSON.stringify(handle(new TextDecoder("utf-8", { fatal: true }).decode(input))) + "\n",
          );
        } catch {
          // Schema errors may contain the owner's token.
          socket.end('{"ok":false,"error":"admission refused"}\n');
        }
      });
    });
    server.maxConnections = 8;
    server.listen(socketPath);
    return {
      server,
      close: () => {
        for (const socket of sockets) socket.destroy();
        server.close();
      },
    };
  }
  return {
    held,
    listen,
    handle,
    socketPath,
    enterVoice: () => {
      if (held()) return false;
      calls++;
      return true;
    },
    leaveVoice: () => {
      calls--;
    },
    enterClaim: () => {
      claims++;
    },
    leaveClaim: () => {
      claims--;
    },
  };
}

export const openAdmission = (stateDir: string, dbPath: string, revision: string | undefined) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const now = () => clock.currentTimeMillisUnsafe();
    if (revision === undefined) {
      const file = NodePath.join(stateDir, "admission", "lease.json");
      const lease = NodeFS.existsSync(file)
        ? decodeLease(NodeFS.readFileSync(file, "utf8"))
        : undefined;
      if (lease?.phase === "committed" || (lease?.phase === "holding" && now() < lease.expiresAt))
        throw new Error("A managed release requires its full revision");
      return null;
    }
    return makeAdmission(
      stateDir,
      revision,
      () => {
        const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        try {
          const row = db
            .prepare(`SELECT
       (SELECT count(*) FROM orchestration_v2_projection_runs r WHERE r.status IN ('running','waiting','preparing','starting')
        AND NOT (r.status='starting' AND EXISTS (SELECT 1 FROM orchestration_v2_effect_outbox e WHERE e.thread_id=r.thread_id AND e.effect_type='provider-turn.start' AND e.status='pending' AND json_extract(e.payload_json,'$.runId')=r.run_id))) +
       (SELECT count(*) FROM orchestration_v2_effect_outbox WHERE status='running' AND effect_type IN ('provider-turn.start','provider-turn.restart','provider-runtime.continue')) AS active`)
            .get();
          if (typeof row?.active !== "number") throw new Error("Unknown active count");
          return row.active;
        } finally {
          db.close();
        }
      },
      now,
    );
  });
