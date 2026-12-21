import { assert, it } from "@effect/vitest";

import { announcedWork } from "./announcedWork.ts";

// Endings agents really wrote: work they could start themselves, then the turn ended.
const STALLS = [
  "The isolated test passed. Next is connecting the installation history.",
  "What remains is verifying the restore on a fresh machine.",
  "Next is to check the recovered files.",
  "| Step 6: shared memory | Waiting on the fork setup |\n\nI'll start on the monitor now unless you'd rather have the Codex hooks first.",
  "The clean fix is to let each agent connect to the hub itself. I'll research that next.",
  "I'd do them after registration works.\n\nI'm starting with step 1 now: the test Authelia and the passkey import check.",
  "Not done yet: the stock-confidence labels. If you want them on the page, I start that next.",
  "Still open: should I start fresh agents for the two unfinished forum reader sets?",
  "That's a small engine change, and I'll build it next.",
  "Shall I go ahead with the test?",
  "Next I'll mock that bar on the real layout, in two versions: a thin slide strip between the rows, and a line only. I'll also look for why `b` and `v` get cancelled so often.",
  "Next, I will wire the parser into the importer.",
  "First I'll rebuild the index.",
  "I'm moving on to the editor designers.",
  "I'm starting the mock now.",
  "My own remaining part is about a day. I'll ask dotfiles today to schedule the rules path switch (step 1), because steps 2 and 3 wait on it.",
];

const LEGITIMATE_ENDINGS = [
  "Next is waiting for the installer.",
  "The bench is offline. Next is checking the restore.",
  "I need approval. Next is connecting the hardware.",
  "Access is blocked. Next is to verify the result.",
  "Bench access is pending. Next is connecting the hardware.",
  "Next is checking the restore when the bench is available.",
  "What remains is verifying the device after you approve access.",
  "Next is connecting the device if you agree.",
  "Next is to verify the result once the build finishes.",
  "Next is buying the replacement.",
  "What remains is a decision.",
  "Next is testing, but the lab is offline.",
  "Next is checking the files. I need your approval first.",
  "Shall I send the reply to Stefan?",
  "Point 1 is still open: should I make both sign-ups now, paid with your card?",
  "- **Phone notifications:** should I run our own ntfy server on staging (recommended, 80 %)?",
  "Should I build option 1 (vision model) or option 2 (local shape measuring)?",
  "My scan is running; I'll pass the cause to its owner when it's back.",
  "Anything you want changed in the one you pick, tell me and I'll change the mock first.",
  "I'll tell you as soon as it's live.",
  "Mocks: [A](file:///a.html), [B](file:///b.html), [C](file:///c.html).\n\n**Which direction, or what should I take from which?**",
  "I'll leave the deploy waiting, without `--now`.",
  "Next I'll check the result once the release is green.",
  "Now I'm waiting for desktop's deploy.",
  "The build is green and the release is out. Ctrl+K lists threads first.",
  "I'll start on the parser now.\n\n" + "The parser is done and its tests pass. ".repeat(40),
  "You paused me, so I'm starting nothing else.",
  "I'm not starting anything new until you resume me.",
  "I'm starting no new work now.",
  "",
  'The hook refused my ending because it quoted "I\'ll do X next" while describing your reactor.',
  "> I'll start on the monitor now.\n\nThat is what the session wrote before it stopped.",
];

it("finds announced work an agent could start itself", () => {
  for (const text of STALLS) assert.isNotNull(announcedWork(text), text);
});

it("lets through a required yes, a choice, a wait and a plain result", () => {
  for (const text of LEGITIMATE_ENDINGS) assert.isNull(announcedWork(text), text);
});

it("recognizes typographic contractions without changing the source excerpt", () => {
  const reported = "Next I’ll verify how to silence it specifically on MC61 during automated tests";
  assert.strictEqual(announcedWork(reported), reported);
  for (const text of [...STALLS, ...LEGITIMATE_ENDINGS]) {
    assert.strictEqual(
      announcedWork(text.replaceAll("'", "’")) !== null,
      announcedWork(text) !== null,
    );
  }
});
