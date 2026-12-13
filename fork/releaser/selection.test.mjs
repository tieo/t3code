import * as NodeAssert from "node:assert/strict";
import { test } from "vite-plus/test";
import ci from "../../.github/scripts/ci-changes.cjs";
import selection from "./selection.cjs";

const { readWorkspace, decide } = ci;
const { selectSuites } = selection;

const packages = readWorkspace();
const names = packages.filter((pkg) => pkg.hasTest).map((pkg) => pkg.name);
const evidence = { sha: "a".repeat(40), fingerprint: "b".repeat(64), passed: names };
const web = "apps/web/src/components/zen/ZenView.tsx";
function plan(paths, receipt = evidence, workspace = packages) {
  return selectSuites(names, receipt, evidence.fingerprint, () => paths, {
    readWorkspace: () => workspace,
    decide,
  });
}

test("a web change keeps the complete web suite and its test consumers", () => {
  NodeAssert.deepEqual(plan([web]).sort(), ["@t3tools/scripts", "@t3tools/web"]);
  NodeAssert.deepEqual(plan([]), []);
  NodeAssert.ok(plan(["apps/server/src/example.test.ts"]).includes("t3"));
  NodeAssert.ok(
    plan(["packages/client-runtime/src/state/zenOverview.ts"]).includes("@t3tools/mobile"),
  );
});

test("incomplete evidence, missing owners and unknown inputs select everything", () => {
  for (const receipt of [
    null,
    {},
    { ...evidence, passed: names.slice(1) },
    { ...evidence, fingerprint: "old" },
    { ...evidence, sha: "bad" },
  ]) {
    NodeAssert.deepEqual(plan([web], receipt), names);
  }
  NodeAssert.deepEqual(plan([web], evidence, []), names);
  for (const input of ["pnpm-lock.yaml", "vite.config.ts", "other/new", "apps/web/package.json"]) {
    NodeAssert.deepEqual(plan([input]), names);
  }
});

test("validation only credits suites passed at the exact revision and toolchain", () => {
  const passed = ["@t3tools/web", "@t3tools/scripts"];
  const proof = { ...evidence, passed };
  const remaining = (receipt) =>
    selection.validationSuites(names, receipt, evidence.sha, evidence.fingerprint);
  NodeAssert.deepEqual(
    remaining(proof),
    names.filter((name) => !passed.includes(name)),
  );
  for (const receipt of [
    null,
    {},
    { ...proof, sha: "c".repeat(40) },
    { ...proof, fingerprint: "old" },
    { ...proof, passed: ["unknown"] },
    { ...proof, passed: [...passed, ...passed] },
  ])
    NodeAssert.deepEqual(remaining(receipt), names);
});

test("only the measured validation workload can use the smaller reservation", () => {
  const measured = [
    "effect-codex-app-server",
    "@t3tools/task-cache",
    "effect-acp",
    "@t3tools/oxlint-plugin-t3code",
  ];
  const key = selection.smallValidationKey(measured, evidence.fingerprint);
  NodeAssert.equal(key, evidence.fingerprint);
  NodeAssert.equal(selection.smallValidationKey(measured.toReversed(), evidence.fingerprint), key);
  for (const other of [[], [...measured, "t3"], ["t3", ...measured.slice(1)], measured.slice(1)]) {
    NodeAssert.equal(selection.smallValidationKey(other, evidence.fingerprint), undefined);
  }
  NodeAssert.equal(selection.smallValidationKey(measured, "unknown"), undefined);
  NodeAssert.notEqual(selection.smallValidationKey(measured, "c".repeat(64)), key);
});
