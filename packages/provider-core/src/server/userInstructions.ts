import type * as Effect from "effect/Effect";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

/** One file from the `agentInstructionFiles` setting, read when a provider session starts. */
export interface UserInstructionFile {
  readonly path: string;
  readonly text: string;
}

/** One file, or files of which the provider reads only the first that exists. */
export type InstructionFileChoice = string | ReadonlyArray<string>;

/**
 * The instruction files a provider reads by itself. T3 Code leaves out a listed file whose real
 * path is among them, so the agent never gets the same rules twice.
 */
export interface NativeInstructionSources {
  /** The session's working directory; project files are looked up from here. */
  readonly cwd: string | null;
  /**
   * Files the provider reads in every session, such as `~/.codex/AGENTS.md` (`~` is expanded).
   * A list stands for files of which the provider reads only the first that exists.
   */
  readonly globalFiles: ReadonlyArray<InstructionFileChoice>;
  /** Names, relative to a directory, the provider reads in the working directory and above it. */
  readonly projectFileNames: ReadonlyArray<InstructionFileChoice>;
  /**
   * Project names read only when none of `absentOf` exists in the working directory or above it
   * (Claude Code reads AGENTS.md only while no CLAUDE.md-family file exists in that range).
   */
  readonly projectFileNamesWhenAbsent?: {
    readonly absentOf: ReadonlyArray<string>;
    readonly names: ReadonlyArray<InstructionFileChoice>;
  };
  /**
   * How far up from the working directory project files are read: only the working directory,
   * up to the Git root (Codex, OpenCode), or up to the filesystem root (Claude Code, the default).
   */
  readonly projectSearch?: "cwd" | "git-root" | "filesystem-root";
  /**
   * Folders whose `.md` files, searched recursively, the provider loads in every session, except a
   * file whose front matter matches `conditional` (it loads only for some files or on request).
   * Project folders are relative to the working directory.
   */
  readonly ruleDirectories?: {
    readonly global: ReadonlyArray<string>;
    readonly project: ReadonlyArray<string>;
    readonly conditional: RegExp;
  };
  /** Claude Code also loads the files its memory files import with `@path`. */
  readonly followsImports?: boolean;
  /**
   * Per-session memory files the provider loads by itself for this cwd, such as Claude's
   * auto-memory `MEMORY.md`. `{encodedCwd}` expands to the cwd with `/` replaced by `-`; `{canonicalMemory}` expands to the shared canonical memory file for the cwd's repo.
   * The shared canonical memory file is left out of delivery when it is among these (or
   * resolves to the same real path), so it is never sent twice.
   */
  readonly autoMemoryFiles?: ReadonlyArray<string>;
  /** Why this session cannot take the user's files at all; each listed file is then reported. */
  readonly deliveryBlocked?: string;
}

/**
 * Reads the user's instruction files for one session. Never fails: a file that cannot be read is
 * reported to the user in the thread and left out.
 */
export type LoadUserInstructions = (
  native: NativeInstructionSources,
  /** The thread a shared session starts for, when it is not the one that opened the session. */
  threadId?: ThreadId,
) => Effect.Effect<ReadonlyArray<UserInstructionFile>>;

const textEncoder = new TextEncoder();
const byteLength = (value: string) => textEncoder.encode(value).length;

const fileOpen = (path: string, part?: string) =>
  `<user_instruction_file path=${JSON.stringify(path)}${part === undefined ? "" : ` part="${part}"`}>`;
const FILE_CLOSE = "</user_instruction_file>";
const HEADER =
  "The user's own instruction files follow. They apply to every session, like a global AGENTS.md.";

/** One block for harnesses whose system prompt or first message takes text of any size. */
export function formatUserInstructions(files: ReadonlyArray<UserInstructionFile>): string {
  if (files.length === 0) return "";
  return [
    "<user_instructions>",
    HEADER,
    ...files.map((file) => `${fileOpen(file.path)}\n${file.text.trimEnd()}\n${FILE_CLOSE}`),
    "</user_instructions>",
  ].join("\n");
}

/** Splits a string into pieces of at most `maxBytes` UTF-8 bytes, at line ends where it can. */
function splitByBytes(text: string, maxBytes: number): Array<string> {
  const pieces: Array<string> = [];
  let current = "";
  let currentBytes = 0;
  const flush = () => {
    if (current !== "") pieces.push(current);
    current = "";
    currentBytes = 0;
  };
  for (const line of text.split(/(?<=\n)/)) {
    const lineBytes = byteLength(line);
    if (currentBytes + lineBytes <= maxBytes) {
      current += line;
      currentBytes += lineBytes;
      continue;
    }
    flush();
    if (lineBytes <= maxBytes) {
      current = line;
      currentBytes = lineBytes;
      continue;
    }
    for (const char of line) {
      const charBytes = byteLength(char);
      if (currentBytes + charBytes > maxBytes) flush();
      current += char;
      currentBytes += charBytes;
    }
  }
  flush();
  return pieces;
}

/**
 * Sections of at most `maxBytes` UTF-8 bytes each, in reading order, for harnesses that cap each
 * instruction entry (Codex truncates `additionalContext` values over 4,000 bytes).
 */
export function userInstructionSections(
  files: ReadonlyArray<UserInstructionFile>,
  maxBytes: number,
): Array<string> {
  const sections: Array<string> = [];
  for (const [index, file] of files.entries()) {
    const header = index === 0 ? `${HEADER}\n` : "";
    // Room for the widest part label this file could need.
    const wrapperBytes =
      byteLength(header) + byteLength(fileOpen(file.path, "9999/9999")) + FILE_CLOSE.length + 2;
    const pieces = splitByBytes(file.text.trimEnd(), Math.max(256, maxBytes - wrapperBytes));
    for (const [pieceIndex, piece] of pieces.entries()) {
      const part = pieces.length === 1 ? undefined : `${pieceIndex + 1}/${pieces.length}`;
      // Only the line end goes, since the closing tag starts a new line; a cut inside a line keeps every character.
      const body = piece.endsWith("\n") ? piece.slice(0, -1) : piece;
      sections.push(
        `${pieceIndex === 0 ? header : ""}${fileOpen(file.path, part)}\n${body}\n${FILE_CLOSE}`,
      );
    }
  }
  return sections;
}

type NativeSources = Omit<NativeInstructionSources, "cwd">;

export function relocateGlobalRules(
  sources: NativeSources,
  defaultHome: string,
  configuredHome: string | undefined,
): ReadonlyArray<InstructionFileChoice> {
  const home = configuredHome?.trim();
  if (!home) return sources.globalFiles;
  const relocate = (file: string) =>
    file.startsWith(`${defaultHome}/`) ? home + file.slice(defaultHome.length) : file;
  return sources.globalFiles.map((choice) =>
    typeof choice === "string" ? relocate(choice) : choice.map(relocate),
  );
}

/**
 * Claude Code's memory files; `configDir` is `CLAUDE_CONFIG_DIR` or `~/.claude`.
 * Since v2.1.277 it also reads project AGENTS.md unless a CLAUDE.md-family file exists in the
 * working directory or above (code.claude.com/docs/en/memory); older/disabled-plugin sessions
 * read CLAUDE.md only, so a listed AGENTS.md can be deduped away there.
 */
export const claudeCodeInstructionSources = (configDir: string): NativeSources => ({
  // The managed policy file of each platform; the others do not exist on the host.
  globalFiles: [
    `${configDir}/CLAUDE.md`,
    "/etc/claude-code/CLAUDE.md",
    "/Library/Application Support/ClaudeCode/CLAUDE.md",
    "C:\\Program Files\\ClaudeCode\\CLAUDE.md",
  ],
  projectFileNames: ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"],
  projectFileNamesWhenAbsent: {
    absentOf: ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"],
    names: ["AGENTS.md", ".claude/AGENTS.md"],
  },
  autoMemoryFiles: [`${configDir}/projects/{encodedCwd}/memory/MEMORY.md`],
  // A rule with `paths:` front matter loads only while Claude works on matching files.
  ruleDirectories: {
    global: [`${configDir}/rules`],
    project: [".claude/rules"],
    conditional: /^paths\s*:/m,
  },
  followsImports: true,
});

/** Codex reads the override instead of AGENTS.md where both exist. */
export const codexInstructionSources = (codexHome: string): NativeSources => ({
  globalFiles: [[`${codexHome}/AGENTS.override.md`, `${codexHome}/AGENTS.md`]],
  projectFileNames: [["AGENTS.override.md", "AGENTS.md"]],
  projectSearch: "git-root",
});

/**
 * OpenCode v1 reads the global CLAUDE.md only without a global AGENTS.md. In the project it reads
 * every AGENTS.md up to the worktree root, and CLAUDE.md files only where no AGENTS.md exists in
 * that whole range, so project CLAUDE.md files are not counted. V2 picks per directory instead
 * (opencode.ai/docs/migrate-v1): see OPENCODE_V2_INSTRUCTION_SOURCES.
 */
export const OPENCODE_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: [["~/.config/opencode/AGENTS.md", "~/.claude/CLAUDE.md"]],
  projectFileNames: ["AGENTS.md"],
  projectSearch: "git-root",
};

/** OpenCode v2 uses a directory's CLAUDE.md only where that same directory has no AGENTS.md. */
export const OPENCODE_V2_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: [["~/.config/opencode/AGENTS.md", "~/.claude/CLAUDE.md"]],
  projectFileNames: [["AGENTS.md", "CLAUDE.md"]],
  projectSearch: "git-root",
};

/** Cursor's agent applies the project's AGENTS.md and CLAUDE.md, in the project root only. */
export const CURSOR_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: [],
  projectFileNames: ["AGENTS.md", "CLAUDE.md"],
  projectSearch: "cwd",
};

/**
 * Kiro always includes its steering files, except those whose `inclusion:` front matter makes them
 * load for matching files or on request, and the workspace's AGENTS.md.
 */
export const KIRO_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: [],
  projectFileNames: ["AGENTS.md"],
  projectSearch: "cwd",
  ruleDirectories: {
    global: ["~/.kiro/steering"],
    project: [".kiro/steering"],
    conditional: /^inclusion\s*:\s*(?!always\b)/m,
  },
};

/**
 * Antigravity's rules are cumulative, not replacement-based (antigravity.google/docs/rules):
 * GEMINI.md and AGENTS.md both load when both exist, at each workspace level up to the repo root.
 */
export const ANTIGRAVITY_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: [
    "~/.gemini/GEMINI.md",
    "~/.gemini/AGENTS.md",
    "~/.gemini/config/GEMINI.md",
    "~/.gemini/config/AGENTS.md",
  ],
  projectFileNames: ["GEMINI.md", "AGENTS.md", ".agents/GEMINI.md", ".agents/AGENTS.md"],
  projectSearch: "git-root",
};

/**
 * Muse (verified live, 1.5.5): AGENTS.md beats CLAUDE.md per directory, globally from
 * ~/.config/muse/; ~/.claude/CLAUDE.md and ~/.agents/AGENTS.md are not read. Cwd only.
 */
export const MUSE_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: [["~/.config/muse/AGENTS.md", "~/.config/muse/CLAUDE.md"]],
  projectFileNames: [["AGENTS.md", "CLAUDE.md"]],
  projectSearch: "cwd",
  autoMemoryFiles: [
    "~/.local/share/muse/memory/projects/{encodedCwdNoDash}-{fnvCwd}/MEMORY.md",
    "~/.local/share/muse/memory/personal/MEMORY.md",
  ],
};

/**
 * fx: $FX_HOME/AGENTS.md plus project AGENTS.md up to home (nested files load on demand,
 * so uncounted). Docs-verified only; no fx binary on the probe hosts.
 */
export const fxInstructionSources = (fxHome: string): NativeSources => ({
  globalFiles: [`${fxHome}/AGENTS.md`],
  projectFileNames: ["AGENTS.md"],
  projectSearch: "git-root",
});

/**
 * Copilot CLI combines its own files with AGENTS.md, CLAUDE.md (and .claude/CLAUDE.md) and
 * GEMINI.md project files (docs.github.com Copilot CLI custom instructions).
 */
export const copilotInstructionSources = (copilotHome: string): NativeSources => ({
  globalFiles: [`${copilotHome}/copilot-instructions.md`],
  projectFileNames: [
    "AGENTS.md",
    "CLAUDE.md",
    ".claude/CLAUDE.md",
    "GEMINI.md",
    ".github/copilot-instructions.md",
  ],
  projectSearch: "git-root",
});

/**
 * Kimi Code reads AGENTS.md and .kimi-code/AGENTS.md in the project plus $KIMI_CODE_HOME/AGENTS.md
 * globally. Guides disagree on ~/.agents/AGENTS.md, so it is not counted here: delivering it
 * twice is the safe side.
 */
export const kimiInstructionSources = (kimiHome: string): NativeSources => ({
  globalFiles: [`${kimiHome}/AGENTS.md`],
  projectFileNames: ["AGENTS.md", ".kimi-code/AGENTS.md"],
  projectSearch: "git-root",
});

/** Droid reads AGENTS.md/CLAUDE.md at each level up to the git root, including .factory/ and .agents/. */
export const DROID_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: ["~/.factory/AGENTS.md"],
  projectFileNames: ["AGENTS.md", "CLAUDE.md", ".factory/AGENTS.md", ".agents/AGENTS.md"],
  projectSearch: "git-root",
};

/** Mistral Vibe loads ~/.vibe/AGENTS.md (or $VIBE_HOME) and every project AGENTS.md up to the trust root. */
export const vibeInstructionSources = (vibeHome: string): NativeSources => ({
  globalFiles: [`${vibeHome}/AGENTS.md`],
  projectFileNames: ["AGENTS.md"],
  projectSearch: "git-root",
});

/** Devin CLI reads AGENTS.md/AGENT.md/CLAUDE.md rules, ~/.claude/CLAUDE.md globally, and its config-dir AGENTS.md. */
export const DEVIN_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: ["~/.config/devin/AGENTS.md", "~/.claude/CLAUDE.md"],
  projectFileNames: ["AGENTS.md", "AGENT.md", "CLAUDE.md"],
  projectSearch: "git-root",
};

/**
 * omp loads project AGENTS.md and CLAUDE.md cumulatively up to the repo root, and globally
 * ~/.omp/agent/AGENTS.md instead of ~/.claude/CLAUDE.md. CLAUDE.local.md is skipped by default.
 */
export const OMP_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: [["~/.omp/agent/AGENTS.md", "~/.claude/CLAUDE.md"]],
  projectFileNames: ["AGENTS.md", "CLAUDE.md"],
  projectSearch: "git-root",
};

/** Pi reads one context file per directory: AGENTS.override.md replaces AGENTS.md/CLAUDE.md there. */
export const PI_INSTRUCTION_SOURCES: NativeSources = {
  globalFiles: [
    ["~/.pi/agent/AGENTS.override.md", "~/.pi/agent/AGENTS.md", "~/.pi/agent/CLAUDE.md"],
  ],
  projectFileNames: [["AGENTS.override.md", "AGENTS.md", "CLAUDE.md"]],
};
