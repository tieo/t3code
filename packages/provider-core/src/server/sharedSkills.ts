/**
 * Shared skill roots (`~/.agents/skills`, `~/.claude/skills` and their
 * project counterparts) for drivers whose own runtime does not enumerate
 * them into the provider catalog: Muse lists them itself, OpenCode's
 * server only sees its config-dir roots, and an instance with an isolated
 * config home then reports no skills at all. Scanning the shared roots
 * keeps the composer catalog provider-neutral.
 *
 * @module provider-core/server/sharedSkills
 */
import type { ServerProviderSkill } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

type SkillRoot = {
  readonly directory: string;
  readonly scope: "user" | "project";
};

const SHARED_RELATIVE_ROOTS = [".agents/skills", ".claude/skills"] as const;

const MAX_SKILL_FILE_BYTES = 64 * 1024;

function scalarValue(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const quoted = /^['"]/.test(trimmed) && /['"]$/.test(trimmed) && trimmed.length >= 2;
  const value = quoted ? trimmed.slice(1, -1) : trimmed;
  return value.trim() || undefined;
}

/**
 * Line-based frontmatter read: `name:`/`description:` scalars from the
 * leading `---` block. A block that never closes is malformed and the
 * skill is skipped; no block names the skill by its folder.
 */
export function parseSharedSkillMetadata(
  contents: string,
  folderName: string,
): { readonly name: string; readonly description?: string } | undefined {
  const opening = /^---\r?\n/.exec(contents) ?? (/^---$/.test(contents.trim()) ? ["---"] : null);
  if (!opening) {
    return folderName.trim() ? { name: folderName } : undefined;
  }
  const rest = contents.slice(opening[0].length);
  const closing = /\r?\n---(?:\r?\n|$)/.exec(rest);
  if (!closing) return undefined;
  let name: string | undefined;
  let description: string | undefined;
  for (const line of rest.slice(0, closing.index).split(/\r?\n/)) {
    const match = /^([A-Za-z][\w-]*):\s?(.*)$/.exec(line);
    if (!match) continue;
    if (match[1] === "name" && name === undefined) name = scalarValue(match[2] ?? "");
    else if (match[1] === "description" && description === undefined) {
      description = scalarValue(match[2] ?? "");
    }
  }
  const resolved = name ?? folderName;
  if (!resolved.trim() || /[\/\\\u0000-\u001f\u007f]/.test(resolved)) return undefined;
  return { name: resolved, ...(description ? { description } : {}) };
}

const discoverSkillsInRoot = Effect.fnUntraced(function* (root: SkillRoot) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fileSystem
    .readDirectory(root.directory)
    .pipe(Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<string>)));
  const skills: Array<ServerProviderSkill> = [];
  for (const entry of entries.toSorted((left, right) => left.localeCompare(right))) {
    const skillFile = path.join(root.directory, entry, "SKILL.md");
    const contents = yield* fileSystem.readFileString(skillFile).pipe(
      Effect.catchCause(() => Effect.succeed(undefined)),
      Effect.map((text) =>
        text !== undefined && text.length <= MAX_SKILL_FILE_BYTES * 4 ? text : undefined,
      ),
    );
    if (contents === undefined) continue;
    const metadata = parseSharedSkillMetadata(contents, entry);
    if (!metadata) continue;
    skills.push({
      name: metadata.name,
      path: skillFile,
      scope: root.scope,
      enabled: true,
      ...(metadata.description
        ? { description: metadata.description, shortDescription: metadata.description }
        : {}),
    });
  }
  return skills;
});

/**
 * Skills under the shared roots, project scope before user scope, first
 * name winning (a project skill shadows a user skill of the same name).
 * A folder reached twice through symlinked roots counts once.
 */
export const discoverSharedSkills = Effect.fn("discoverSharedSkills")(function* (input: {
  readonly homeDir: string;
  readonly cwd?: string;
}) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const realPath = (target: string) =>
    fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
  const roots: Array<SkillRoot> = [];
  if (input.cwd) {
    for (const relative of SHARED_RELATIVE_ROOTS) {
      roots.push({ directory: path.join(input.cwd, relative), scope: "project" });
    }
  }
  for (const relative of SHARED_RELATIVE_ROOTS) {
    roots.push({ directory: path.join(input.homeDir, relative), scope: "user" });
  }
  const seenFolders = new Set<string>();
  const seenNames = new Set<string>();
  const found: Array<ServerProviderSkill> = [];
  for (const root of roots) {
    for (const skill of yield* discoverSkillsInRoot(root)) {
      const folder = yield* realPath(path.dirname(skill.path));
      if (seenFolders.has(folder) || seenNames.has(skill.name)) continue;
      seenFolders.add(folder);
      seenNames.add(skill.name);
      found.push(skill);
    }
  }
  return found;
});

/** Catalog merge for composer parity: primary entries win by name. */
export function mergeServerProviderSkills(
  primary: ReadonlyArray<ServerProviderSkill>,
  extra: ReadonlyArray<ServerProviderSkill>,
): ReadonlyArray<ServerProviderSkill> {
  const byName = new Map<string, ServerProviderSkill>();
  for (const skill of [...extra].reverse()) byName.set(skill.name, skill);
  for (const skill of primary) byName.set(skill.name, skill);
  return [...byName.values()].toSorted((left, right) => left.name.localeCompare(right.name));
}
