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

test("a validation set gets a smaller reservation only inside a measured set", () => {
  const four = [
    "effect-codex-app-server",
    "@t3tools/task-cache",
    "effect-acp",
    "@t3tools/oxlint-plugin-t3code",
  ];
  const six = [...four, "@t3tools/contracts", "@t3tools/secret-provider-core"];
  const memOf = (remaining, fingerprint = evidence.fingerprint) => {
    const key = selection.smallValidationKey(remaining, fingerprint);
    return key === undefined ? undefined : selection.validationKeyMem(key);
  };
  // Measured: the four at 2.26 GiB, the six (169fe41) at 2.94 GiB, each with headroom.
  NodeAssert.equal(memOf(four), "3");
  NodeAssert.equal(memOf(four.toReversed()), "3");
  NodeAssert.equal(memOf(six), "4");
  NodeAssert.equal(memOf(["@t3tools/contracts"]), "4");
  NodeAssert.equal(memOf(four.slice(1)), "3");
  // Anything not inside one measured set, an empty set or an unknown toolchain runs at full size.
  for (const other of [[], [...six, "t3"], ["t3"], ["@t3tools/web", "effect-acp"]]) {
    NodeAssert.equal(memOf(other), undefined);
  }
  NodeAssert.equal(memOf(four, "unknown"), undefined);
  NodeAssert.notEqual(
    selection.smallValidationKey(four, "c".repeat(64)),
    selection.smallValidationKey(four, evidence.fingerprint),
  );
  // A key from before sizing was carried, a bare fingerprint, gets no smaller reservation.
  NodeAssert.equal(selection.validationKeyMem(evidence.fingerprint), undefined);
});
