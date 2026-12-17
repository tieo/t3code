#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- A one-shot dev command; synchronous Node APIs keep it small.
// Runs `gt generate` for each app and writes every catalog with its keys sorted. gt writes keys in
// the order it scans the source, which differs between machines, so one new string would reorder
// every catalog. Sorted hash keys land new keys at scattered lines, so two branches that each add
// keys do not conflict on rebase, while the same key with two values still does.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { vitePlusCommand } from "./check-changed-command.ts";

const APPS = ["apps/web", "apps/mobile", "apps/desktop"];
const root = NodePath.resolve(import.meta.dirname, "..");
const cwdApp = APPS.find((app) => NodePath.resolve(root, app) === process.cwd());
const requested = process.argv.slice(2);
const apps = requested.length > 0 ? requested : cwdApp ? [cwdApp] : APPS;

type Catalog = Record<string, unknown>;
const readCatalogs = (dir: string) =>
  new Map(
    NodeFS.readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => {
        const catalog: Catalog = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, file), "utf8"));
        return [file, catalog] as const;
      }),
  );

const written: Array<string> = [];
for (const app of apps) {
  if (!APPS.includes(app))
    throw new Error(`${app} has no GT catalogs; use one of ${APPS.join(", ")}`);
  const dir = NodePath.join(root, app, "src/i18n/translations");
  const before = readCatalogs(dir);
  // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
  const gt = NodeChildProcess.spawnSync(
    process.execPath,
    ["node_modules/gt/bin/main.js", "generate"],
    {
      cwd: NodePath.join(root, app),
      stdio: "inherit",
    },
  );
  if (gt.status !== 0) {
    process.exitCode = gt.status ?? 1;
    continue;
  }
  for (const [file, generated] of readCatalogs(dir)) {
    const previous = before.get(file) ?? {};
    const ordered: Catalog = {};
    for (const key of Object.keys(generated).toSorted())
      ordered[key] = key in previous ? previous[key] : generated[key];
    const path = NodePath.join(dir, file);
    NodeFS.writeFileSync(path, `${JSON.stringify(ordered, null, 2)}\n`);
    written.push(path);
  }
}

if (written.length > 0) {
  const [command, args] = vitePlusCommand(["fmt", ...written]);
  const fmt = NodeChildProcess.spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (fmt.status !== 0) process.exitCode = fmt.status ?? 1;
}
