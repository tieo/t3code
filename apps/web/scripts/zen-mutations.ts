// Checks that Zen's model test catches each listed break of Zen's decisions: every mutation runs
// in its own copy of the Zen files with random seeds, and one the model passes is reported missed.
// Usage, from apps/web: node scripts/zen-mutations.ts [runs] [name prefix...]; ZEN_MUTATION_JOBS
// sets how many run at once.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

interface Mutation {
  readonly name: string;
  /** Run only the model's tests whose name matches; all of them when empty. */
  readonly rule: string;
  readonly file: "zenMachine.ts" | "zenOutbox.ts";
  readonly edits: ReadonlyArray<readonly [old: string, neu: string]>;
}

const MUTATIONS: ReadonlyArray<Mutation> = [
  {
    name: "M2 a refused offline answer keeps its text from the message box",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["const kept = keepText(ctx, [entry, ...notes]);", "const kept = false;"]],
  },
  {
    name: "M3 a late landing moves a user who went on",
    rule: "moves on to the item after",
    file: "zenMachine.ts",
    edits: [["  if (s.moves !== from.moves) return;\n", ""]],
  },
  {
    name: "M4 a refused Done, Keep or Remind leaves no word on its card",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      ['const drop = own && !(outcome === "refused" && isLeave(entry));', "const drop = own;"],
    ],
  },
  {
    name: "M5 a delayed Done marks its reply read ten days late",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        'readAt: item.kind === "reply" ? iso(ctx.io.now) : null,',
        'readAt: item.kind === "reply" ? iso(ctx.io.now + 864_000_000) : null,',
      ],
    ],
  },
  {
    name: "M6 a number key ignores the section the user is in",
    rule: "keys answer",
    file: "zenMachine.ts",
    edits: [
      [
        'const active = zenActiveSection(s.card.sections, s.chosen[zenThreadKey(thread)] ?? null);\n  if (active?.kind !== "question"',
        'const active = zenActiveSection(s.card.sections, null);\n  if (active?.kind !== "question"',
      ],
    ],
  },
  {
    name: "M7 a Done while another waits queues a second",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        "if (item === null || s.closing[item.key] !== undefined) return;\n      const actions",
        "if (item === null) return;\n      const actions",
      ],
      [
        "      if (zenLeavePending(s, item.key, ctx.io.now) !== null) return;\n      const pins = takePins(ctx, item.key);",
        "      const pins = takePins(ctx, item.key);",
      ],
    ],
  },
  {
    name: "M8 a closing that did not land keeps its item closed",
    rule: "reachable",
    file: "zenMachine.ts",
    edits: [
      [
        "function dropClosingOf(ctx: Ctx, commandId: string) {\n  if (",
        "function dropClosingOf(ctx: Ctx, commandId: string) {\n  if (commandId.length > 0) return;\n  if (",
      ],
    ],
  },
  {
    name: "M9 a Done, Keep or Remind whose outcome nobody knows is dropped",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        '    writeOutbox(ctx, [\n      {\n        op: "release",',
        '    if (isLeave(entry)) {\n      writeOutbox(ctx, [{ op: "drop", id, commandId: entry.commandId, notes: false }]);\n      return;\n    }\n    writeOutbox(ctx, [\n      {\n        op: "release",',
      ],
    ],
  },
  {
    name: "M10 a refused answer keeps showing as answered here",
    rule: "elsewhere",
    file: "zenMachine.ts",
    edits: [
      [
        "      if (own) setCommandState(ctx, mark, zenThreadKey(thread), entry.commandId, null);\n      // Refused",
        "      // Refused",
      ],
    ],
  },
  {
    name: "R1 a refusal another window's send heard leaves the notes nowhere",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        '      if (outcome === "refused" && entry.kind === "read" && entry.notes !== undefined && !notesSent)',
        '      if (outcome === "refused" && entry.kind === "read" && entry.notes !== undefined && notesSent)',
      ],
    ],
  },
  {
    name: "R2 a send nobody knows the end of goes again with no wait",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        "const at = ctx.io.now + threadOutboxRetryDelayMs(attempts);",
        "const at = ctx.io.now + 0 * threadOutboxRetryDelayMs(attempts);",
      ],
    ],
  },
  {
    name: "R3 an older copy's change removes a newer entry",
    rule: "",
    file: "zenOutbox.ts",
    edits: [
      [
        '      case "drop":\n        results.push(\n          same',
        '      case "drop":\n        results.push(\n          current !== undefined',
      ],
    ],
  },
  {
    name: "R6 a step outlives the claim it went under",
    rule: "",
    file: "zenOutbox.ts",
    edits: [
      [
        "const CLAIM_MS = ZEN_STEP_BOUND_MS + 30_000;",
        "const CLAIM_MS = ZEN_STEP_BOUND_MS - 30_000;",
      ],
    ],
  },
  {
    name: "R8 a closing page hands on nothing it had not stored",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        "  return state.outbox.writes.flatMap((write) =>",
        "  return state.outbox.writes.slice(0, 0).flatMap((write) =>",
      ],
    ],
  },
  {
    name: "R9 a second hand-off sends again what went out",
    rule: "",
    file: "zenOutbox.ts",
    edits: [
      [
        "        if (gone[op.entry.commandId] !== undefined) {",
        "        if (gone[op.entry.commandId] === null) {",
      ],
    ],
  },
  {
    name: "R7 an undo that failed says nothing",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        '      if (outcome === "refused")\n        ctx.effects.push({\n          type: "toast",\n          toast: { kind: "undo-failed"',
        '      if (outcome === "refused" && outcome.length < 0)\n        ctx.effects.push({\n          type: "toast",\n          toast: { kind: "undo-failed"',
      ],
    ],
  },
];

const web = NodePath.join(import.meta.dirname, "..");
const zen = NodePath.join(web, "src/components/zen");
const [runs = "1000", ...only] = process.argv.slice(2);
const chosen = MUTATIONS.filter(
  (mutation) => only.length === 0 || only.some((prefix) => mutation.name.startsWith(prefix)),
);

/** Runs one mutation in its own copy and says whether the model failed on it. */
function check(mutation: Mutation, index: number): Promise<{ caught: boolean; detail: string }> {
  const dir = NodePath.join(web, `src/components/zen-mutant-${index}`);
  NodeFS.rmSync(dir, { recursive: true, force: true });
  NodeFS.mkdirSync(dir);
  for (const name of ["zenMachine.ts", "zenOutbox.ts", "zen.logic.ts", "zen.model.test.ts"])
    NodeFS.cpSync(NodePath.join(zen, name), NodePath.join(dir, name));
  const path = NodePath.join(dir, mutation.file);
  let source = NodeFS.readFileSync(path, "utf8");
  for (const [old, neu] of mutation.edits) {
    if (source.split(old).length !== 2) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
      return Promise.resolve({ caught: false, detail: "its pattern is not in the code once" });
    }
    source = source.replace(old, neu);
  }
  NodeFS.writeFileSync(path, source);
  const args = ["test", "run", `src/components/zen-mutant-${index}/zen.model.test.ts`];
  if (mutation.rule !== "") args.push("-t", mutation.rule);
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      NodePath.join(web, "../../node_modules/.bin/vp"),
      args,
      {
        cwd: web,
        env: { ...process.env, ZEN_MODEL_SEED: "random", ZEN_MODEL_RUNS: runs },
        maxBuffer: 64 * 1024 * 1024,
        timeout: 1_800_000,
      },
      (error, stdout, stderr) => {
        NodeFS.rmSync(dir, { recursive: true, force: true });
        const lines = `${stdout}${stderr}`.replaceAll(/\u001b\[[0-9;]*m/g, "").split("\n");
        const violation = lines.find((line) => line.includes("✗"))?.trim() ?? "";
        resolve({ caught: error !== null && violation !== "", detail: violation.slice(0, 300) });
      },
    );
  });
}

const results = new Map<string, { caught: boolean; detail: string }>();
let next = 0;
const workers = Array.from(
  {
    // A batch slot may report one core; ZEN_MUTATION_JOBS sets how many copies run at once.
    length: Math.max(
      1,
      Math.min(
        chosen.length,
        Number(process.env.ZEN_MUTATION_JOBS ?? Math.floor(NodeOS.availableParallelism() / 2)),
      ),
    ),
  },
  async () => {
    while (next < chosen.length) {
      const index = next++;
      results.set(chosen[index]!.name, await check(chosen[index]!, index));
    }
  },
);
await Promise.all(workers);
let missed = 0;
for (const mutation of chosen) {
  const result = results.get(mutation.name)!;
  if (!result.caught) missed += 1;
  console.log(`${result.caught ? "caught" : "MISSED"}  ${mutation.name}`);
  if (result.detail !== "") console.log(`        ${result.detail}`);
}
process.exitCode = missed === 0 ? 0 : 1;
