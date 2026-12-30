// oxlint-disable effecttsgo/node-builtin-import -- Provokes file, stream and permission failures of the Promise-based rewrite with Node built-ins.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";
import { afterEach, describe, expect, it } from "@effect/vitest";

import {
  applyToFile,
  assertPlanKeepsChain,
  planRewrite,
  conversationRevision,
  scanTranscript,
  TranscriptEditRefusal,
  writeRewritten,
  type EditOperation,
} from "./transcriptEdit.ts";

const dirs: Array<string> = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

const LINES = [
  `{"parentUuid":null,"type":"user","uuid":"u1","message":{"role":"user","content":"hello"}}`,
  `{"parentUuid":"u1","type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Read","input":{}}]}}`,
  `{"parentUuid":"a1","type":"user","uuid":"r1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"body"}]}}`,
  `{"parentUuid":"r1","type":"assistant","uuid":"a2","message":{"role":"assistant","content":[{"type":"text","text":"done"}]}}`,
  `{"parentUuid":"a2","type":"user","uuid":"u2","message":{"role":"user","content":"next"}}`,
];

function fixture(mode = 0o644) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "editor-safety-"));
  dirs.push(dir);
  const source = NodePath.join(dir, "s.jsonl");
  NodeFS.writeFileSync(source, `${LINES.join("\n")}\n`, { mode });
  NodeFS.chmodSync(source, mode);
  return { dir, source };
}

// Filesystem round trips give a competing apply time to reach the copy step, with no clock wait.
const turns = async (path: string) => {
  for (let i = 0; i < 25; i += 1) await NodeFSP.stat(path);
};
const leftovers = (dir: string) => NodeFS.readdirSync(dir).filter((name) => name !== "s.jsonl");
const parsedLines = (path: string) =>
  NodeFS.readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { uuid: string; parentUuid: string | null });

const planOf = async (path: string, operations: ReadonlyArray<EditOperation>) => {
  const scan = await scanTranscript(path);
  const plan = planRewrite(scan, operations);
  return { scan, plan };
};

describe("concurrent applies", () => {
  it("serialise per file: the second one refuses on the revision, the transcript is whole", async () => {
    const { dir, source } = fixture();
    const revision = await conversationRevision(source);
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const run = (text: string) =>
      applyToFile({
        path: source,
        expectedRevision: revision,
        operations: [{ _tag: "edit", uuid: "u2", text }],
        makeCopy: async () => {
          await gate;
          return "copy";
        },
      });
    const both = Promise.allSettled([run("first"), run("second")]);
    // both have passed their first revision check and wait at the copy, unless the lock holds one back
    await turns(source);
    open();
    const settled = await both;
    expect(settled.map((entry) => entry.status).toSorted()).toEqual(["fulfilled", "rejected"]);
    const rejected = settled.find((entry) => entry.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(TranscriptEditRefusal);
    expect((rejected.reason as TranscriptEditRefusal).reason).toBe("conflict");
    expect(parsedLines(source)).toHaveLength(LINES.length);
    expect(leftovers(dir)).toEqual([]);
  });
});

describe("stopped apply", () => {
  it("a write stopped before the rename never renames and leaves no temporary file", async () => {
    const { dir, source } = fixture();
    const before = NodeFS.readFileSync(source);
    const controller = new AbortController();
    const result = applyToFile({
      path: source,
      expectedRevision: await conversationRevision(source),
      operations: [{ _tag: "edit", uuid: "u2", text: "late" }],
      makeCopy: async () => {
        controller.abort();
        return "copy";
      },
      signal: controller.signal,
    });
    await expect(result).rejects.toBeDefined();
    expect(Buffer.compare(NodeFS.readFileSync(source), before)).toBe(0);
    expect(leftovers(dir)).toEqual([]);
  });
});

describe("file mode", () => {
  it("keeps the original's mode, 0600 stays 0600", async () => {
    const { source } = fixture(0o600);
    await applyToFile({
      path: source,
      expectedRevision: await conversationRevision(source),
      operations: [{ _tag: "edit", uuid: "u2", text: "x" }],
      makeCopy: async () => "copy",
    });
    expect(NodeFS.statSync(source).mode & 0o777).toBe(0o600);
  });
});

describe("two inserts after the same entry", () => {
  it("chain, the second after the first, and the old child follows the last", async () => {
    const { source } = fixture();
    const { scan, plan } = await planOf(source, [
      { _tag: "insert", afterUuid: "a2", role: "user", text: "X" },
      { _tag: "insert", afterUuid: "a2", role: "user", text: "Y" },
    ]);
    assertPlanKeepsChain(scan, plan);
    const entries = plan.inserted.get(3)!;
    expect(entries).toHaveLength(2);
    expect(entries[0]!.parentUuid).toBe("a2");
    expect(entries[1]!.parentUuid).toBe(entries[0]!.uuid);
    expect(plan.relinked.get("u2")).toBe(entries[1]!.uuid);
  });
});

describe("Claude chain refusals", () => {
  it("refuses a delete that leaves the chain starting with a tool call", async () => {
    const { source } = fixture();
    const { scan, plan } = await planOf(source, [{ _tag: "delete", uuid: "u1" }]);
    // u1's child a1 is a tool call and would become the root
    expect(() => assertPlanKeepsChain(scan, plan)).toThrow(TranscriptEditRefusal);
  });

  it("refuses an insert between a tool call and its result", async () => {
    const { source } = fixture();
    const scan = await scanTranscript(source);
    expect(() =>
      planRewrite(scan, [{ _tag: "insert", afterUuid: "a1", role: "user", text: "X" }]),
    ).toThrow(TranscriptEditRefusal);
  });
});

describe("stream failures", () => {
  it("a failing destination stream ends the write with its error instead of hanging", async () => {
    const { dir, source } = fixture();
    const { scan, plan } = await planOf(source, []);
    const failing = () =>
      new NodeStream.Writable({
        write(_chunk, _encoding, callback) {
          callback(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }));
        },
      });
    await expect(
      writeRewritten(source, NodePath.join(dir, "out"), scan, plan, { openStream: failing }),
    ).rejects.toMatchObject({ code: "ENOSPC" });
  });
});
