// oxlint-disable effecttsgo/node-builtin-import -- runs once at test setup, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterAll } from "vite-plus/test";
import { unsetInheritedGitRepositoryEnv } from "./gitRepositoryEnv.ts";

// A test run started from `git bisect run`, `git rebase --exec` or a hook inherits GIT_DIR. Every git
// command a test or the code under test starts would then write into that repository.
// oxlint-disable-next-line t3code/no-global-process-runtime -- test bootstrap needs the real host before Effect is loaded.
const inherited = unsetInheritedGitRepositoryEnv(process.env, process.platform);
for (const name of Object.keys(inherited)) {
  delete process.env[name];
}

// Host git config (a global core.hooksPath, commit signing, a global ignore file) otherwise reaches
// every fixture repository. `git -c` from an outer git command arrives as GIT_CONFIG_PARAMETERS.
for (const name of Object.keys(process.env)) {
  if (/^GIT_CONFIG(?:_PARAMETERS|_COUNT|_KEY_\d+|_VALUE_\d+|_SYSTEM|_GLOBAL)?$/iu.test(name)) {
    delete process.env[name];
  }
}
const configDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3code-test-git-"));
const emptyFile = NodePath.join(configDir, "empty").replaceAll("\\", "/");
NodeFS.writeFileSync(emptyFile, "");
// Unset, excludesFile falls back to ~/.config/git/ignore. core.attributesFile stays unset:
// checkpoint capture spends a git command on a configured value, which tests count.
const globalConfig = NodePath.join(configDir, "config");
NodeFS.writeFileSync(globalConfig, `[core]\n\texcludesFile = ${emptyFile}\n`);
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
afterAll(() => NodeFS.rmSync(configDir, { recursive: true, force: true }));
