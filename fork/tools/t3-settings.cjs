#!/usr/bin/env node
// Declared values and linked views into settings.json before the server starts
// (README.md).
"use strict";
const fs = require("node:fs");
const path = require("node:path");

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);

function apply(settings, { set = {}, linkedViews = null }) {
  const next = { ...settings };
  if (linkedViews) {
    const ids = new Set(linkedViews.map((v) => v.id));
    const kept = (Array.isArray(next.linkedViews) ? next.linkedViews : []).filter(
      (v) => !ids.has(v?.id),
    );
    next.linkedViews = [...kept, ...linkedViews];
  }
  Object.assign(next, set);
  return next;
}

function parseArgs(argv) {
  let file = null;
  let set = {};
  let linkedViews = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--set") set = JSON.parse(fs.readFileSync(argv[++i], "utf8"));
    else if (a === "--linked-views") linkedViews = JSON.parse(fs.readFileSync(argv[++i], "utf8"));
    else if (!a.startsWith("--") && !file) file = a;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!file)
    throw new Error(
      "usage: t3-settings <settings.json> [--set <values.json>] [--linked-views <views.json>]",
    );
  if (!isObj(set)) throw new Error("--set must name a JSON object");
  if (
    linkedViews !== null &&
    (!Array.isArray(linkedViews) || !linkedViews.every((v) => isObj(v) && typeof v.id === "string"))
  ) {
    throw new Error("--linked-views must name a JSON array of views with an id");
  }
  return { file, set, linkedViews };
}

function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`t3-settings: ${error.message}`);
    return 2;
  }
  const { file } = args;
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    console.error(`t3-settings: ${file} is not readable JSON (${error.message}); left as it is`);
    return 1;
  }
  if (!isObj(settings)) {
    console.error(`t3-settings: ${file} is not a JSON object; left as it is`);
    return 1;
  }
  const next = apply(settings, args);
  if (JSON.stringify(next) === JSON.stringify(settings)) return 0;
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temporary, file);
  return 0;
}

module.exports = { apply };

if (require.main === module) process.exitCode = main();
