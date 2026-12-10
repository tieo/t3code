import { Command } from "effect/cli";

import packageJson from "../package.json" with { type: "json" };

import { exportCommand } from "./cli/export.ts";
import { jobCommand } from "./cli/jobs.ts";
import { openItemsCommand } from "./cli/openItems.ts";
import { threadCommand } from "./cli/thread.ts";
import { runCommandLine } from "./cliRunner.ts";

/** binMain routes `TOOLS_CLI_COMMANDS` here. */
const toolsCli = Command.make("t3").pipe(
  Command.withSubcommands([threadCommand, openItemsCommand, jobCommand, exportCommand]),
);

export function runToolsCli() {
  runCommandLine(Command.run(toolsCli, { version: packageJson.version }));
}
