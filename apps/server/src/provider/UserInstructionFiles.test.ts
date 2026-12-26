import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  ANTIGRAVITY_INSTRUCTION_SOURCES,
  claudeCodeInstructionSources,
  codexInstructionSources,
  copilotInstructionSources,
  DEVIN_INSTRUCTION_SOURCES,
  DROID_INSTRUCTION_SOURCES,
  fxInstructionSources,
  kimiInstructionSources,
  MUSE_INSTRUCTION_SOURCES,
  OMP_INSTRUCTION_SOURCES,
  OPENCODE_V2_INSTRUCTION_SOURCES,
  PI_INSTRUCTION_SOURCES,
  vibeInstructionSources,
} from "@t3tools/provider-core/server/userInstructions";
import { claudeMemoryImports, loadUserInstructionFiles } from "./UserInstructionFiles.ts";

describe("user instruction files", () => {
  it.effect("skips files Claude Code imports from its memory file and reports missing ones", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${home}/.claude`);
      yield* fileSystem.makeDirectory(`${home}/rules`);
      yield* fileSystem.makeDirectory(`${home}/project`);
      yield* fileSystem.writeFileString(`${home}/rules/general.md`, "General rule.");
      yield* fileSystem.writeFileString(`${home}/rules/personal.md`, "Personal rule.");
      yield* fileSystem.writeFileString(`${home}/rules/extra.md`, "Extra rule.");
      yield* fileSystem.writeFileString(
        `${home}/.claude/CLAUDE.md`,
        "# Host\n\n@~/rules/general.md\n@../rules/personal.md\n\n```\n@~/rules/extra.md\n```\n",
      );
      const paths = [
        "~/rules/general.md",
        `${home}/rules/personal.md`,
        `${home}/rules/extra.md`,
        `${home}/rules/missing.md`,
        "relative.md",
      ];

      const claude = yield* loadUserInstructionFiles(
        paths,
        { cwd: `${home}/project`, ...claudeCodeInstructionSources("~/.claude") },
        home,
      );
      assert.deepStrictEqual(
        claude.files.map((file) => file.text),
        ["Extra rule."],
      );
      assert.deepStrictEqual(claude.loadedNatively, [
        "~/rules/general.md",
        `${home}/rules/personal.md`,
      ]);
      assert.deepStrictEqual(claude.problems, [
        { path: `${home}/rules/missing.md`, reason: "not found" },
        { path: "relative.md", reason: "not an absolute path" },
      ]);

      // Codex does not follow imports, so it gets every readable file.
      const codex = yield* loadUserInstructionFiles(
        paths,
        { cwd: `${home}/project`, ...codexInstructionSources(`${home}/.codex`) },
        home,
      );
      assert.deepStrictEqual(
        codex.files.map((file) => file.text),
        ["General rule.", "Personal rule.", "Extra rule."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("counts only the file a provider picks among alternatives", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${home}/.codex`);
      yield* fileSystem.writeFileString(`${home}/.codex/AGENTS.override.md`, "Override.");
      yield* fileSystem.writeFileString(`${home}/.codex/AGENTS.md`, "Shadowed.");
      const loaded = yield* loadUserInstructionFiles(
        [`${home}/.codex/AGENTS.md`, `${home}/.codex/AGENTS.override.md`],
        { cwd: null, ...codexInstructionSources(`${home}/.codex`) },
        home,
      );
      assert.deepStrictEqual(
        loaded.files.map((file) => file.text),
        ["Shadowed."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("counts unconditional Claude rules and resolves imports from a symlink's folder", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${home}/.claude/rules/nested`, { recursive: true });
      yield* fileSystem.makeDirectory(`${home}/store`);
      yield* fileSystem.writeFileString(`${home}/always.md`, "Always.");
      yield* fileSystem.writeFileString(`${home}/scoped.md`, "Scoped.");
      yield* fileSystem.writeFileString(`${home}/.claude/imported.md`, "Imported.");
      yield* fileSystem.writeFileString(`${home}/store/imported.md`, "Wrong folder.");
      yield* fileSystem.writeFileString(
        `${home}/.claude/rules/nested/always.md`,
        "@../../../always.md",
      );
      yield* fileSystem.writeFileString(
        `${home}/.claude/rules/scoped.md`,
        "---\npaths:\n  - src/**\n---\n@../../scoped.md",
      );
      // The memory file is a symlink into another folder, as with home-manager.
      yield* fileSystem.writeFileString(`${home}/store/CLAUDE.md`, "@imported.md");
      yield* fileSystem.symlink(`${home}/store/CLAUDE.md`, `${home}/.claude/CLAUDE.md`);
      const loaded = yield* loadUserInstructionFiles(
        [
          `${home}/always.md`,
          `${home}/scoped.md`,
          `${home}/.claude/imported.md`,
          `${home}/store/imported.md`,
        ],
        { cwd: null, ...claudeCodeInstructionSources(`${home}/.claude`) },
        home,
      );
      assert.deepStrictEqual(
        loaded.files.map((file) => file.text),
        ["Scoped.", "Wrong folder."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports every file when the session cannot take them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(`${home}/rule.md`, "Rule.");
      const loaded = yield* loadUserInstructionFiles(
        [`${home}/rule.md`],
        { cwd: null, globalFiles: [], projectFileNames: [], deliveryBlocked: "blocked" },
        home,
      );
      assert.deepStrictEqual(loaded.files, []);
      assert.deepStrictEqual(loaded.problems, [{ path: `${home}/rule.md`, reason: "blocked" }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("dedupes project AGENTS.md for Claude only when no CLAUDE.md-family file exists", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${home}/project/sub`, { recursive: true });
      yield* fileSystem.writeFileString(`${home}/project/AGENTS.md`, "Agents.");
      yield* fileSystem.writeFileString(`${home}/project/sub/AGENTS.md`, "Sub agents.");
      const native = { cwd: `${home}/project/sub`, ...claudeCodeInstructionSources("~/.claude") };
      const paths = [`${home}/project/AGENTS.md`, `${home}/project/sub/AGENTS.md`];

      const agentsOnly = yield* loadUserInstructionFiles(paths, native, home);
      assert.deepStrictEqual(agentsOnly.files, []);
      assert.deepStrictEqual(agentsOnly.loadedNatively, paths);

      // A CLAUDE.md anywhere above suppresses Claude's AGENTS.md reading, so it is delivered.
      yield* fileSystem.writeFileString(`${home}/project/CLAUDE.md`, "Claude.");
      const suppressed = yield* loadUserInstructionFiles(paths, native, home);
      assert.deepStrictEqual(
        suppressed.files.map((file) => file.text),
        ["Agents.", "Sub agents."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "counts both Antigravity names, Pi override, and OpenCode v2 per-directory choice",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const home = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.makeDirectory(`${home}/project/.git`, { recursive: true });
        yield* fileSystem.makeDirectory(`${home}/.pi/agent`, { recursive: true });
        yield* fileSystem.makeDirectory(`${home}/.gemini`);
        yield* fileSystem.writeFileString(`${home}/project/GEMINI.md`, "Gemini.");
        yield* fileSystem.writeFileString(`${home}/project/AGENTS.md`, "Agents.");
        yield* fileSystem.writeFileString(`${home}/project/CLAUDE.md`, "Claude.");
        yield* fileSystem.writeFileString(`${home}/.pi/agent/AGENTS.override.md`, "Override.");
        yield* fileSystem.writeFileString(`${home}/.pi/agent/AGENTS.md`, "Pi agents.");
        yield* fileSystem.writeFileString(`${home}/.gemini/GEMINI.md`, "Global gemini.");
        yield* fileSystem.writeFileString(`${home}/.gemini/AGENTS.md`, "Global agents.");
        const cwd = `${home}/project`;

        const antigravity = yield* loadUserInstructionFiles(
          [
            `${home}/project/GEMINI.md`,
            `${home}/project/AGENTS.md`,
            `${home}/.gemini/GEMINI.md`,
            `${home}/.gemini/AGENTS.md`,
          ],
          { cwd, ...ANTIGRAVITY_INSTRUCTION_SOURCES },
          home,
        );
        assert.deepStrictEqual(antigravity.files, []);

        const pi = yield* loadUserInstructionFiles(
          [`${home}/.pi/agent/AGENTS.md`, `${home}/.pi/agent/AGENTS.override.md`],
          { cwd, ...PI_INSTRUCTION_SOURCES },
          home,
        );
        assert.deepStrictEqual(
          pi.files.map((file) => file.text),
          ["Pi agents."],
        );

        const opencode = yield* loadUserInstructionFiles(
          [`${home}/project/AGENTS.md`, `${home}/project/CLAUDE.md`],
          { cwd, ...OPENCODE_V2_INSTRUCTION_SOURCES },
          home,
        );
        assert.deepStrictEqual(
          opencode.files.map((file) => file.text),
          ["Claude."],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("counts Muse and fx native files, and delivers their non-native counterparts", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${home}/project/.git`, { recursive: true });
      yield* fileSystem.makeDirectory(`${home}/.config/muse`, { recursive: true });
      yield* fileSystem.makeDirectory(`${home}/.claude`);
      yield* fileSystem.makeDirectory(`${home}/.fx`);
      yield* fileSystem.writeFileString(`${home}/.config/muse/AGENTS.md`, "Muse global.");
      yield* fileSystem.writeFileString(`${home}/.config/muse/CLAUDE.md`, "Muse shadowed.");
      yield* fileSystem.writeFileString(`${home}/.claude/CLAUDE.md`, "Claude global.");
      yield* fileSystem.writeFileString(`${home}/.fx/AGENTS.md`, "fx global.");
      yield* fileSystem.writeFileString(`${home}/project/AGENTS.md`, "Project agents.");
      yield* fileSystem.writeFileString(`${home}/project/CLAUDE.md`, "Project claude.");
      const cwd = `${home}/project`;
      const muse = yield* loadUserInstructionFiles(
        [
          `${home}/.config/muse/AGENTS.md`,
          `${home}/.config/muse/CLAUDE.md`,
          `${home}/.claude/CLAUDE.md`,
          `${home}/project/AGENTS.md`,
          `${home}/project/CLAUDE.md`,
        ],
        { cwd, ...MUSE_INSTRUCTION_SOURCES },
        home,
      );
      // Muse picks AGENTS.md over CLAUDE.md in both places; ~/.claude/CLAUDE.md is not its file.
      assert.deepStrictEqual(
        muse.files.map((file) => file.text),
        ["Muse shadowed.", "Claude global.", "Project claude."],
      );
      const fx = yield* loadUserInstructionFiles(
        [`${home}/.fx/AGENTS.md`, `${home}/.claude/CLAUDE.md`, `${home}/project/AGENTS.md`],
        { cwd, ...fxInstructionSources("~/.fx") },
        home,
      );
      assert.deepStrictEqual(
        fx.files.map((file) => file.text),
        ["Claude global."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("counts the generic ACP flavors' native files", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(`${home}/project/.git`, { recursive: true });
      yield* fileSystem.makeDirectory(`${home}/.copilot`);
      yield* fileSystem.makeDirectory(`${home}/.kimi-code`);
      yield* fileSystem.makeDirectory(`${home}/.factory`);
      yield* fileSystem.makeDirectory(`${home}/.vibe`);
      yield* fileSystem.makeDirectory(`${home}/.claude`);
      yield* fileSystem.makeDirectory(`${home}/.omp/agent`, { recursive: true });
      yield* fileSystem.writeFileString(
        `${home}/.copilot/copilot-instructions.md`,
        "Copilot global.",
      );
      yield* fileSystem.writeFileString(`${home}/.kimi-code/AGENTS.md`, "Kimi global.");
      yield* fileSystem.writeFileString(`${home}/.factory/AGENTS.md`, "Droid global.");
      yield* fileSystem.writeFileString(`${home}/.vibe/AGENTS.md`, "Vibe global.");
      yield* fileSystem.writeFileString(`${home}/.claude/CLAUDE.md`, "Claude global.");
      yield* fileSystem.writeFileString(`${home}/.omp/agent/AGENTS.md`, "Omp global.");
      yield* fileSystem.writeFileString(`${home}/project/AGENTS.md`, "Project agents.");
      yield* fileSystem.writeFileString(`${home}/project/CLAUDE.md`, "Project claude.");
      const cwd = `${home}/project`;
      const copilot = yield* loadUserInstructionFiles(
        [
          `${home}/.copilot/copilot-instructions.md`,
          `${home}/project/AGENTS.md`,
          `${home}/project/CLAUDE.md`,
        ],
        { cwd, ...copilotInstructionSources("~/.copilot") },
        home,
      );
      assert.deepStrictEqual(
        copilot.files.map((file) => file.text),
        [],
      );
      const kimi = yield* loadUserInstructionFiles(
        [`${home}/.kimi-code/AGENTS.md`, `${home}/project/AGENTS.md`, `${home}/project/CLAUDE.md`],
        { cwd, ...kimiInstructionSources("~/.kimi-code") },
        home,
      );
      assert.deepStrictEqual(
        kimi.files.map((file) => file.text),
        ["Project claude."],
      );
      const droid = yield* loadUserInstructionFiles(
        [`${home}/.factory/AGENTS.md`, `${home}/project/AGENTS.md`, `${home}/project/CLAUDE.md`],
        { cwd, ...DROID_INSTRUCTION_SOURCES },
        home,
      );
      assert.deepStrictEqual(
        droid.files.map((file) => file.text),
        [],
      );
      const vibe = yield* loadUserInstructionFiles(
        [`${home}/.vibe/AGENTS.md`, `${home}/project/AGENTS.md`, `${home}/project/CLAUDE.md`],
        { cwd, ...vibeInstructionSources("~/.vibe") },
        home,
      );
      assert.deepStrictEqual(
        vibe.files.map((file) => file.text),
        ["Project claude."],
      );
      const devin = yield* loadUserInstructionFiles(
        [`${home}/.claude/CLAUDE.md`, `${home}/project/AGENTS.md`],
        { cwd, ...DEVIN_INSTRUCTION_SOURCES },
        home,
      );
      assert.deepStrictEqual(
        devin.files.map((file) => file.text),
        [],
      );
      const omp = yield* loadUserInstructionFiles(
        [
          `${home}/.omp/agent/AGENTS.md`,
          `${home}/.claude/CLAUDE.md`,
          `${home}/project/AGENTS.md`,
          `${home}/project/CLAUDE.md`,
        ],
        { cwd, ...OMP_INSTRUCTION_SOURCES },
        home,
      );
      // omp picks its own global over ~/.claude/CLAUDE.md, and reads both project files.
      assert.deepStrictEqual(
        omp.files.map((file) => file.text),
        ["Claude global."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("injects the canonical repo memory for providers without a native store", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      const main = `${home}/repo`;
      yield* fileSystem.makeDirectory(`${main}/.git/worktrees/wt`, { recursive: true });
      const worktree = `${home}/wt`;
      yield* fileSystem.makeDirectory(worktree, { recursive: true });
      yield* fileSystem.writeFileString(`${worktree}/.git`, `gitdir: ${main}/.git/worktrees/wt\n`);
      const fnv1a64 = (s: string) => {
        let h = 0xcbf29ce484222325n;
        for (const b of new TextEncoder().encode(s)) {
          h ^= BigInt(b);
          h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
        }
        return h.toString(16).padStart(16, "0");
      };
      const canonicalDir = `${home}/.local/share/muse/memory/projects/${main.replaceAll("/", "-").replace(/^-/, "")}-${fnv1a64(main)}`;
      yield* fileSystem.makeDirectory(canonicalDir, { recursive: true });
      yield* fileSystem.writeFileString(`${canonicalDir}/MEMORY.md`, "Canonical memory marker.");

      const loaded = yield* loadUserInstructionFiles(
        [],
        { cwd: worktree, ...PI_INSTRUCTION_SOURCES },
        home,
      );
      assert.deepStrictEqual(
        loaded.files.map((file) => file.text),
        ["Canonical memory marker."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not duplicate the canonical memory for Claude, which loads it natively", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      const project = `${home}/repo`;
      yield* fileSystem.makeDirectory(`${project}/.git`, { recursive: true });
      const fnv1a64 = (s: string) => {
        let h = 0xcbf29ce484222325n;
        for (const b of new TextEncoder().encode(s)) {
          h ^= BigInt(b);
          h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
        }
        return h.toString(16).padStart(16, "0");
      };
      const canonicalDir = `${home}/.local/share/muse/memory/projects/${project.replaceAll("/", "-").replace(/^-/, "")}-${fnv1a64(project)}`;
      yield* fileSystem.makeDirectory(canonicalDir, { recursive: true });
      yield* fileSystem.writeFileString(`${canonicalDir}/MEMORY.md`, "Canonical memory marker.");
      const claudeMemory = `${home}/.claude/projects/${project.replaceAll("/", "-")}/memory`;
      yield* fileSystem.makeDirectory(`${home}/.claude/projects/${project.replaceAll("/", "-")}`, {
        recursive: true,
      });
      yield* fileSystem.symlink(canonicalDir, claudeMemory);

      const loaded = yield* loadUserInstructionFiles(
        [],
        { cwd: project, ...claudeCodeInstructionSources(`${home}/.claude`) },
        home,
      );
      assert.deepStrictEqual(loaded.files, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not duplicate the canonical memory for Muse, which loads it natively", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      const project = `${home}/repo`;
      yield* fileSystem.makeDirectory(`${project}/.git`, { recursive: true });
      const fnv1a64 = (s: string) => {
        let h = 0xcbf29ce484222325n;
        for (const b of new TextEncoder().encode(s)) {
          h ^= BigInt(b);
          h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
        }
        return h.toString(16).padStart(16, "0");
      };
      const canonicalDir = `${home}/.local/share/muse/memory/projects/${project.replaceAll("/", "-").replace(/^-/, "")}-${fnv1a64(project)}`;
      yield* fileSystem.makeDirectory(canonicalDir, { recursive: true });
      yield* fileSystem.writeFileString(`${canonicalDir}/MEMORY.md`, "Canonical memory marker.");

      const loaded = yield* loadUserInstructionFiles(
        [],
        { cwd: project, ...MUSE_INSTRUCTION_SOURCES },
        home,
      );
      assert.deepStrictEqual(loaded.files, []);

      // From a worktree, Muse loads its own worktree-keyed memory, not the canonical
      // repo one, so the canonical file is delivered rather than deduped away.
      const worktree = `${home}/wt`;
      yield* fileSystem.makeDirectory(`${home}/repo/.git/worktrees/wt`, { recursive: true });
      yield* fileSystem.makeDirectory(worktree, { recursive: true });
      yield* fileSystem.writeFileString(
        `${worktree}/.git`,
        `gitdir: ${project}/.git/worktrees/wt\n`,
      );
      const fromWorktree = yield* loadUserInstructionFiles(
        [],
        { cwd: worktree, ...MUSE_INSTRUCTION_SOURCES },
        home,
      );
      assert.deepStrictEqual(
        fromWorktree.files.map((file) => file.text),
        ["Canonical memory marker."],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("reads imports outside code", () => {
    assert.deepStrictEqual(
      claudeMemoryImports("See @a.md and `@b.md`.\n```\n@c.md\n```\nmail me@d.md\n@~/e.md"),
      ["a.md", "~/e.md"],
    );
  });
});
