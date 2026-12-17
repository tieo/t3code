// oxlint-disable effecttsgo/node-builtin-import -- Builds transcript files in a temp directory and reads them back to compare bytes.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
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

// Odd spacing and key order on purpose: an untouched line must come back as the same bytes.
const LINES = [
  `{"type":"session-owner","owner":"t3"}`,
  `{"parentUuid":null,"type":"user","uuid":"u1","message":{"role":"user","content":"hello  there"}}`,
  `{ "type": "api-request", "weird":  [1,2,3] }`,
  `{"parentUuid":"u1","type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Read","input":{"p":"x"}}]}}`,
  `{"parentUuid":"a1","type":"user","uuid":"r1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"file body"}]}}`,
  `{"parentUuid":"r1","type":"assistant","uuid":"a2","message":{"role":"assistant","content":[{"type":"text","text":"done é ✓"}]}}`,
  `{"parentUuid":"a2","type":"user","uuid":"u2","message":{"role":"user","content":"next"}}`,
];

function fixture(lines: ReadonlyArray<string> = LINES, trailingNewline = true) {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "session-editor-"));
  dirs.push(dir);
  const source = NodePath.join(dir, "s.jsonl");
  NodeFS.writeFileSync(source, lines.join("\n") + (trailingNewline ? "\n" : ""));
  return { dir, source, destination: NodePath.join(dir, "out.jsonl") };
}

async function apply(operations: ReadonlyArray<EditOperation>, trailingNewline = true) {
  const { source, destination } = fixture(LINES, trailingNewline);
  const scan = await scanTranscript(source);
  const plan = planRewrite(scan, operations);
  assertPlanKeepsChain(scan, plan);
  await writeRewritten(source, destination, scan, plan);
  const original = NodeFS.readFileSync(source);
  const result = NodeFS.readFileSync(destination);
  return { original, result, resultLines: result.toString("utf8").split("\n") };
}

describe("transcript rewrite", () => {
  it("writes untouched lines byte for byte, unknown kinds included", async () => {
    const { result, original } = await apply([{ _tag: "edit", uuid: "u2", text: "changed" }]);
    expect(result.length).not.toBe(original.length);
    const lines = result.toString("utf8").split("\n");
    for (const index of [0, 1, 2, 3, 4, 5]) expect(lines[index]).toBe(LINES[index]);
    expect(JSON.parse(lines[6]!).message.content).toBe("changed");
  });

  it("is byte-identical when nothing changes, with and without a final newline", async () => {
    for (const trailing of [true, false]) {
      const { result, original } = await apply([], trailing);
      expect(Buffer.compare(result, original)).toBe(0);
    }
  });

  it("edits the text block of an assistant message and keeps its other blocks", async () => {
    const { resultLines } = await apply([{ _tag: "edit", uuid: "a2", text: "new answer" }]);
    expect(JSON.parse(resultLines[5]!).message.content).toEqual([
      { type: "text", text: "new answer" },
    ]);
  });

  it("deleting a tool call deletes its result and relinks the chain", async () => {
    const { resultLines } = await apply([{ _tag: "delete", uuid: "a1" }]);
    expect(resultLines.filter((line) => line.length > 0)).toHaveLength(LINES.length - 2);
    expect(resultLines.join("\n")).not.toContain('"uuid":"a1"');
    expect(resultLines.join("\n")).not.toContain('"uuid":"r1"');
    const a2 = JSON.parse(resultLines.find((line) => line.includes('"uuid":"a2"'))!);
    expect(a2.parentUuid).toBe("u1");
  });

  it("deleting a tool result deletes its call too", async () => {
    const { resultLines } = await apply([{ _tag: "delete", uuid: "r1" }]);
    expect(resultLines.join("\n")).not.toContain("tool_use");
    expect(resultLines.join("\n")).not.toContain("tool_result");
  });

  it("relinks only the changed parentUuid and leaves the rest of the line as written", async () => {
    const { resultLines } = await apply([{ _tag: "delete", uuid: "a2" }]);
    const u2 = resultLines.find((line) => line.includes('"uuid":"u2"'))!;
    expect(u2).toBe(LINES[6]!.replace('"parentUuid":"a2"', '"parentUuid":"r1"'));
  });

  it("deleting the first entry makes its child the root", async () => {
    const { resultLines } = await apply([
      { _tag: "delete", uuid: "u1" },
      { _tag: "delete", uuid: "a1" },
    ]);
    const a2 = JSON.parse(resultLines.find((line) => line.includes('"uuid":"a2"'))!);
    expect(a2.parentUuid).toBeNull();
  });

  it("inserts a message between its anchor and the anchor's child", async () => {
    const { resultLines } = await apply([
      { _tag: "insert", afterUuid: "a2", role: "user", text: "inserted" },
    ]);
    const inserted = JSON.parse(resultLines[6]!);
    expect(inserted.message.content).toBe("inserted");
    expect(inserted.parentUuid).toBe("a2");
    const u2 = JSON.parse(resultLines[7]!);
    expect(u2.uuid).toBe("u2");
    expect(u2.parentUuid).toBe(inserted.uuid);
  });

  it("refuses an unknown entry and a non-message edit", async () => {
    const { source } = fixture();
    const scan = await scanTranscript(source);
    expect(() => planRewrite(scan, [{ _tag: "delete", uuid: "nope" }])).toThrow(
      TranscriptEditRefusal,
    );
    expect(() => planRewrite(scan, [{ _tag: "edit", uuid: "a1", text: "x" }])).toThrow(
      TranscriptEditRefusal,
    );
  });

  it("refuses a result whose chain would break", async () => {
    // r1 has no parent link to follow once a1 is gone and a1's own parent is missing.
    const broken = [
      `{"parentUuid":"ghost","type":"user","uuid":"x1","message":{"role":"user","content":"a"}}`,
      `{"parentUuid":"x1","type":"assistant","uuid":"x2","message":{"role":"assistant","content":[{"type":"text","text":"b"}]}}`,
    ];
    const { source } = fixture(broken);
    const scan = await scanTranscript(source);
    // The original already has a dangling parent: not the edit's fault, so a no-op passes.
    expect(() => assertPlanKeepsChain(scan, planRewrite(scan, []))).not.toThrow();
    // A plan that leaves a kept line pointing at a deleted parent breaks the chain.
    const plan = planRewrite(scan, []);
    expect(() =>
      assertPlanKeepsChain(scan, { ...plan, relinked: new Map([["x2", "gone-entry"]]) }),
    ).toThrow(TranscriptEditRefusal);
    // A deleted call whose result survives is refused as well.
    const orphan = fixture(LINES);
    const orphanScan = await scanTranscript(orphan.source);
    const keep = planRewrite(orphanScan, [{ _tag: "delete", uuid: "a1" }]);
    const brokenPlan = { ...keep, deleted: new Set(["a1"]) };
    expect(() => assertPlanKeepsChain(orphanScan, brokenPlan)).toThrow(TranscriptEditRefusal);
  });

  it("counts lines it cannot parse and still scans the rest", async () => {
    const { source } = fixture([...LINES, "{not json"]);
    const scan = await scanTranscript(source);
    expect(scan.unparseableLines).toBe(1);
    expect(scan.lines.find((line) => line.uuid === "u2")?.kind).toBe("user");
  });

  it("caps entry text on the scan", async () => {
    const long = "x".repeat(4000);
    const { source } = fixture([
      `{"parentUuid":null,"type":"user","uuid":"big","message":{"role":"user","content":"${long}"}}`,
    ]);
    const scan = await scanTranscript(source);
    expect(scan.lines[0]!.text).toHaveLength(1500);
    expect(scan.lines[0]!.textTruncated).toBe(true);
  });

  it("refuses to write at a stale revision and leaves the file and no copy behind", async () => {
    const { source } = fixture();
    const revision = await conversationRevision(source);
    NodeFS.appendFileSync(
      source,
      `{"type":"user","uuid":"u3","parentUuid":"u2","message":{"role":"user","content":"late"}}\n`,
    );
    const before = NodeFS.readFileSync(source);
    let copies = 0;
    await expect(
      applyToFile({
        path: source,
        expectedRevision: revision,
        operations: [{ _tag: "edit", uuid: "u2", text: "x" }],
        makeCopy: async () => ++copies,
      }),
    ).rejects.toMatchObject({ reason: "conflict" });
    expect(copies).toBe(0);
    expect(Buffer.compare(NodeFS.readFileSync(source), before)).toBe(0);
    expect(NodeFS.existsSync(`${source}.editor-tmp`)).toBe(false);
  });

  it("applies at the matching revision: copy first, file replaced, new revision returned", async () => {
    const { source } = fixture();
    const revision = await conversationRevision(source);
    const original = NodeFS.readFileSync(source);
    let copied: Buffer | null = null;
    const result = await applyToFile({
      path: source,
      expectedRevision: revision,
      operations: [{ _tag: "edit", uuid: "u2", text: "changed" }],
      makeCopy: async () => {
        copied = NodeFS.readFileSync(source);
        return "copy-1";
      },
    });
    expect(result.copy).toBe("copy-1");
    expect(Buffer.compare(copied!, original)).toBe(0);
    expect(result.revision).toBe(await conversationRevision(source));
    expect(NodeFS.readFileSync(source, "utf8")).toContain('"content":"changed"');
  });

  it("refuses a broken result before anything is copied or written", async () => {
    const { source } = fixture();
    const revision = await conversationRevision(source);
    const before = NodeFS.readFileSync(source);
    let copies = 0;
    await expect(
      applyToFile({
        path: source,
        expectedRevision: revision,
        operations: [{ _tag: "delete", uuid: "nope" }],
        makeCopy: async () => ++copies,
      }),
    ).rejects.toBeInstanceOf(TranscriptEditRefusal);
    expect(copies).toBe(0);
    expect(Buffer.compare(NodeFS.readFileSync(source), before)).toBe(0);
  });
});
