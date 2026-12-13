import assert from "node:assert/strict";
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
  assert.deepEqual(plan([web]).sort(), ["@t3tools/scripts", "@t3tools/web"]);
  assert.deepEqual(plan([]), []);
  assert.ok(plan(["apps/server/src/example.test.ts"]).includes("t3"));
  assert.ok(plan(["packages/client-runtime/src/state/zenOverview.ts"]).includes("@t3tools/mobile"));
});

test("incomplete evidence, missing owners and unknown inputs select everything", () => {
  for (const receipt of [
    null,
    {},
    { ...evidence, passed: names.slice(1) },
    { ...evidence, fingerprint: "old" },
    { ...evidence, sha: "bad" },
  ]) {
    assert.deepEqual(plan([web], receipt), names);
  }
  assert.deepEqual(plan([web], evidence, []), names);
  for (const input of ["pnpm-lock.yaml", "vite.config.ts", "other/new", "apps/web/package.json"]) {
    assert.deepEqual(plan([input]), names);
  }
});
