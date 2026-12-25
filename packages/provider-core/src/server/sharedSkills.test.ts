import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  discoverSharedSkills,
  mergeServerProviderSkills,
  parseSharedSkillMetadata,
} from "./sharedSkills.ts";

describe("parseSharedSkillMetadata", () => {
  it("reads name and description scalars", () => {
    assert.deepEqual(
      parseSharedSkillMetadata(
        '---\nname: "quoted-name"\ndescription: Does things.\n---\nBody',
        "folder",
      ),
      { name: "quoted-name", description: "Does things." },
    );
  });

  it("falls back to the folder name without frontmatter", () => {
    assert.deepEqual(parseSharedSkillMetadata("No frontmatter here.", "folder"), {
      name: "folder",
    });
  });

  it("rejects an unclosed frontmatter block", () => {
    assert.equal(parseSharedSkillMetadata("---\nname: x\nnever closed", "folder"), undefined);
  });
});

describe("discoverSharedSkills", () => {
  it.effect("scans project roots before user roots, first name wins", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-shared-skills-home-" });
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-shared-skills-cwd-" });
      const writeSkill = (root: string, name: string, description?: string) =>
        fileSystem
          .makeDirectory(path.join(root, name), { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(
                path.join(root, name, "SKILL.md"),
                `---\nname: ${name}\n${description ? `description: ${description}\n` : ""}---\n\nBody.\n`,
              ),
            ),
          );
      yield* writeSkill(path.join(home, ".agents/skills"), "user-skill", "User skill.");
      yield* writeSkill(path.join(home, ".claude/skills"), "user-skill");
      yield* writeSkill(path.join(cwd, ".agents/skills"), "user-skill", "Project shadow.");
      yield* writeSkill(path.join(cwd, ".claude/skills"), "project-skill");

      const skills = yield* discoverSharedSkills({ homeDir: home, cwd });

      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.scope]),
        [
          ["user-skill", "project"],
          ["project-skill", "project"],
        ],
      );
      assert.equal(skills[0]?.description, "Project shadow.");
      assert.equal(skills[0]?.enabled, true);
      assert.ok(skills[0]?.path.endsWith(path.join(".agents/skills/user-skill/SKILL.md")));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("mergeServerProviderSkills", () => {
  it("keeps primary entries by name and sorts by name", () => {
    const merged = mergeServerProviderSkills(
      [{ name: "b", path: "/b", enabled: true }],
      [
        { name: "a", path: "/a", enabled: true },
        { name: "b", path: "/other-b", enabled: true },
      ],
    );
    assert.deepEqual(
      merged.map((skill) => [skill.name, skill.path]),
      [
        ["a", "/a"],
        ["b", "/b"],
      ],
    );
  });
});
