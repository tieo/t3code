import { describe, expect, it } from "@effect/vitest";

import { evaluateSettlementEvidence } from "./settlementEvidence.ts";

const gate = (text: string | null, branchAheadOfDefault: number | null = 0, evidence = {}) =>
  evaluateSettlementEvidence({ latestAssistantText: text, branchAheadOfDefault, evidence });

describe("settlement evidence gate", () => {
  it("refuses branch-only code work (commit on a side branch, not main)", () => {
    const result = gate(
      "Rebind done. Commit 56ba4f67e97 is only on branch t3/voice-ctrld-remove-zen, not on main.",
      1,
    );
    expect(result.allowed).toBe(false);
    expect(result.refusals.map((r) => r.kind)).toContain("branch-only");
  });

  it("refuses when git shows commits ahead of the default branch with no merged PR", () => {
    const result = gate("Branch rename fixed and committed.", 1);
    expect(result.allowed).toBe(false);
    expect(result.refusals.map((r) => r.kind)).toEqual(["branch-only"]);
  });

  it("allows branch work shipped through a merged pull request", () => {
    const result = gate("Branch rename fixed and committed.", 1, { mergedPullRequest: true });
    expect(result.allowed).toBe(true);
  });

  it("allows branch work verified on main by the caller", () => {
    const result = gate(" fix committed", 3, { mainCommitVerified: true });
    expect(result.allowed).toBe(true);
  });

  it("refuses an explicit NOT DONE / stays-open final message", () => {
    const result = gate("Bug mxt0r6it-e3a64214 stays open; the fix is not done yet.");
    expect(result.allowed).toBe(false);
    expect(result.refusals.map((r) => r.kind)).toContain("not-done");
  });

  // state:settlement-clause=negated,open
  it("allows subject-negated remains-open closings, refuses genuinely open ones", () => {
    // Thread 813afb0e: the closing sentence says the opposite of the pattern it contains.
    expect(
      gate(
        "Both findings are filed and verified; nothing else in this thread remains open from my side.",
      ).allowed,
    ).toBe(true);
    expect(gate("The issue is no longer open.").allowed).toBe(true);
    expect(gate("Nothing remains open.").allowed).toBe(true);
    // Incident my7yh02r-1e705912: the negated clause follows other clauses
    // in the one sentence instead of leading it.
    expect(
      gate(
        "Confirmed: server healthy on host-a, working tree clean, nothing remains open in this thread.",
      ).allowed,
    ).toBe(true);
    expect(gate("Server healthy, nothing remains open, and all checks pass.").allowed).toBe(true);
    expect(gate("The worker was slow, but nothing remains open.").allowed).toBe(true);
    expect(
      gate("Server healthy, working tree clean, nothing remains open in this thread.").allowed,
    ).toBe(true);
    expect(
      gate("Nothing remains open here, the quote itself is still open for the caller.").allowed,
    ).toBe(false);

    expect(gate("The issue remains open.").allowed).toBe(false);
    expect(gate("Nothing works, but the deploy remains open.").allowed).toBe(false);
    expect(gate("No tests ran, the issue remains open.").allowed).toBe(false);
    expect(gate("The retry changed nothing so the release remains open.").allowed).toBe(false);
    expect(gate("No tests ran so the release remains open.").allowed).toBe(false);
    expect(gate("Nothing remains open here, the release remains open.").allowed).toBe(false);
    // A negated clause never exempts a positive clause in the same sentence,
    // in either order.
    expect(gate("Nothing remains open in this thread, and the deploy remains open.").allowed).toBe(
      false,
    );
    expect(gate("Nothing remains open, but the deploy remains open.").allowed).toBe(false);
    expect(gate("The deploy remains open, but nothing else remains open.").allowed).toBe(false);
    expect(
      gate(
        "Confirmed: server healthy on host-a, working tree clean, nothing remains open in this thread, but the deploy remains open.",
      ).allowed,
    ).toBe(false);
  });

  it("refuses verification-pending claims", () => {
    const result = gate(
      "Settings sync fixed; verification partly done, commit once check reports.",
    );
    expect(result.allowed).toBe(false);
  });

  it("refuses partial verification with nothing deployed (provider-neutral shape)", () => {
    const result = gate(
      "Pi fix shipped but only test-verified (no Pi binary on host-a, instance disabled). Laptop unreachable whole session, nothing deployed or checked there.",
    );
    expect(result.allowed).toBe(false);
    expect(result.refusals.length).toBeGreaterThan(0);
  });

  it("allows partial-verification history when a deployed rev is recorded", () => {
    const result = gate(
      "Only test-verified at first; deployed rev abc1234 now, live proof pass.",
      0,
      {
        deployedRevRecorded: true,
      },
    );
    expect(result.allowed).toBe(true);
  });

  it("refuses settling on another thread's promise in the release gate", () => {
    const result = gate(
      "GlitchTip fix lands with rev in release gate; the owning thread will deploy it.",
    );
    expect(result.allowed).toBe(false);
    expect(result.refusals.map((r) => r.kind)).toContain("relay-promise");
  });

  // state:svc.data=current,legacy-shape
  it("allows a past-tense landed-by-another-session prerequisite, refuses future promises", () => {
    // Forum-crawl thread: done report whose prerequisite fix was landed by
    // another session meanwhile; the thread's own cut is deployed and verified.
    expect(
      gate(
        "Done. The cut is committed, released, verified live, and recorded. Another session landed the equivalent fix on dotfiles main meanwhile; my duplicate fix commit was discarded and the deploy requeued. It reported live with the pin at 602f5e1.",
      ).allowed,
    ).toBe(true);
    expect(
      gate("Another session fixed and deployed the prerequisite; the fix is live and verified.")
        .allowed,
    ).toBe(true);
    // Genuine relay promises stay refused.
    expect(gate("Another session will deploy it once the gate clears.").allowed).toBe(false);
    expect(gate("Another session promised to ship it.").allowed).toBe(false);
    expect(gate("That thread is going to land the fix.").allowed).toBe(false);
    expect(gate("Another session has to deploy it first.").allowed).toBe(false);
  });

  it("refuses an open blocker but allows resolved or explicit-none blocker statements", () => {
    // True-positive open blockers
    expect(gate("Done except the deploy blocker remains.").allowed).toBe(false);
    expect(gate("Blockers: waiting on credentials on host-b.").allowed).toBe(false);
    expect(gate("**Blockers:** CI is still red on arm64.").allowed).toBe(false);
    expect(gate("Open blocker: cannot push to origin/main.").allowed).toBe(false);
    expect(gate("Blockers: none on host-a, but host-b still needs sign-in.").allowed).toBe(false);

    // False-positive explicit none / cleared blockers
    expect(gate("Done; the earlier blocker is resolved.").allowed).toBe(true);
    expect(gate("Shipped and verified.\nBlockers: none.").allowed).toBe(true);
    expect(gate("Shipped and verified.\n**Blockers:** none").allowed).toBe(true);
    expect(gate("- **Blockers:** none remaining.").allowed).toBe(true);
    expect(gate("Open blockers: N/A").allowed).toBe(true);
    expect(gate("All checks passed; no blockers.").allowed).toBe(true);
    expect(gate("No open blockers remain.").allowed).toBe(true);
    expect(gate("Released with 0 blockers.").allowed).toBe(true);
    expect(gate("Status: done, blockers: none.").allowed).toBe(true);
    expect(gate("Blocker-free rollout complete.").allowed).toBe(true);
  });

  it("allows descriptive blocker mentions, refuses blockers on the author's own work", () => {
    expect(
      gate("Forwarded the worker findings (missing ETA/root blocker) to the owner.").allowed,
    ).toBe(true);
    expect(
      gate("Forwarded the report on missing ETA/root blocker, but I cannot ship.").allowed,
    ).toBe(false);
    expect(
      gate("Forwarded the audit on missing ETA/root blocker and a migration blocker remains.")
        .allowed,
    ).toBe(false);
    expect(gate("Forwarded a blocker to the release owner.").allowed).toBe(false);
    // Behaviour description and a delivered-round standing note: findings, not open work.
    expect(
      gate("Supersede (local and remote passes) reports a same-publication unit as a blocker;")
        .allowed,
    ).toBe(true);
    expect(gate("The small-cap PIT archive blocker from Round 54 remains unchanged.").allowed).toBe(
      true,
    );

    // Author-blocked signals in the same sentence still refuse.
    expect(
      gate(
        "Supersede reports a same-publication unit as a blocker, and I cannot finish the rollout.",
      ).allowed,
    ).toBe(false);
    expect(gate("The migration blocker from Round 54 remains.").allowed).toBe(false);
    expect(gate("The deploy blocker remains unchanged and I cannot ship.").allowed).toBe(false);
  });

  it("allows a read-only inventory whose surveyed items are open under a Blockers heading", () => {
    const inventory = [
      "I finished the read-only probe. I changed nothing.",
      "",
      "| Project | State | Next step |",
      "| --- | --- | --- |",
      "| Project A | **OPEN** | awaiting a hardware check |",
      "",
      "**Blockers:**",
      "- Project A is awaiting a hardware check.",
      "- Project B is waiting on a parts delivery.",
      "",
      "That completes the inventory.",
    ].join("\n");
    expect(gate(inventory).allowed).toBe(true);

    // The heading alone claims nothing; a following line about the author's
    // own implementation genuinely blocked still refuses.
    expect(
      gate(
        "I implemented the migration.\n**Blockers:**\n- The migration cannot proceed until the upstream API stops returning 500s, so the fix cannot ship.",
      ).allowed,
    ).toBe(false);
    expect(
      gate("**Blockers:**\n- I cannot finish the rollout until credentials arrive.").allowed,
    ).toBe(false);
    expect(
      gate(
        "I implemented the migration, but I cannot finish it. **Blockers:** The migration cannot proceed until the upstream API stops returning 500s, so the fix cannot ship.",
      ).allowed,
    ).toBe(false);
  });

  it("allows read-only report threads", () => {
    const result = gate("Audit complete. Three findings, all listed above with file links.", null);
    expect(result.allowed).toBe(true);
  });

  it("allows a deployed-with-evidence completion", () => {
    const result = gate(
      "Shipped to origin/main. Deployed rev 1d20ab6d3cd; live proof pass on the user surface.",
      0,
      { mainCommitVerified: true, deployedRevRecorded: true },
    );
    expect(result.allowed).toBe(true);
  });

  it("does not let a text ancestry claim waive git branch-ahead state", () => {
    const result = gate("Commit is an ancestor of origin/main.", 2);
    expect(result.allowed).toBe(false);
  });

  it("escalationRef waives branch-ahead and partial refusals", () => {
    const result = gate("Fix committed on the branch; only test-verified so far.", 2, {
      escalationRef: "deploy board item 42",
    });
    expect(result.allowed).toBe(true);
  });

  it("escalationRef waives an optional-detail unverified mention, never requested scope", () => {
    const lookup =
      "Requested scope verified against the live server (receipt attached). An optional server detail remains unverified.";
    expect(gate(lookup, 0, { escalationRef: "reviewer receipt 42" }).allowed).toBe(true);
    // Without source evidence reviewed by someone else, the same text refuses.
    expect(gate(lookup).allowed).toBe(false);

    // Requested work itself unresolved still refuses with an escalationRef.
    expect(
      gate("The requested migration remains unverified.", 0, {
        escalationRef: "reviewer receipt 42",
      }).allowed,
    ).toBe(false);
    expect(
      gate("Optional check aside, the requested path remains unverified.", 0, {
        escalationRef: "reviewer receipt 42",
      }).allowed,
    ).toBe(false);
  });

  it("escalationRef never waives an explicit not-done", () => {
    const result = gate("The fix is not done; it stays open.", 0, {
      escalationRef: "deploy board item 42",
    });
    expect(result.allowed).toBe(false);
    expect(result.refusals.map((r) => r.kind)).toContain("not-done");
  });

  it("escalationRef never waives a relay promise", () => {
    const result = gate("Landing is promised by another thread in the release gate.", 0, {
      escalationRef: "deploy board item 42",
    });
    expect(result.allowed).toBe(false);
    expect(result.refusals.map((r) => r.kind)).toContain("relay-promise");
  });

  it("allows an empty final message (quiet scheduled run)", () => {
    expect(gate(null, null).allowed).toBe(true);
    expect(gate("", null).allowed).toBe(true);
  });

  it("refuses unverified or compile-only claims even when shipped, but allows negated phrasing", () => {
    // Bad fixture: explicit unverified / compiled-only statement
    const badFixture = gate(
      "Fix pushed to main and live. The browser half is unverified. I checked that by compiling it, not by running it.",
      0,
      { mainCommitVerified: true, deployedRevRecorded: true },
    );
    expect(badFixture.allowed).toBe(false);
    expect(badFixture.refusals.map((r) => r.kind)).toContain("not-done");

    expect(gate("I checked that by compiling it, not by running it.").allowed).toBe(false);
    expect(gate("A test pins both halves, but it is compiled only here.").allowed).toBe(false);
    expect(
      gate("Nothing unverified on the server, but the browser half is unverified.").allowed,
    ).toBe(false);

    // Good fixture: verified live with zero branch commits off main
    const goodFixture = gate(
      "Aligned onto main and settled. Reran the four focused tests on the final merged tree: all pass. Pushed fast-forward to main and verified live: origin/main and the branch both point at 7173400f, zero branch commits are off main.",
      0,
      { mainCommitVerified: true, deployedRevRecorded: true },
    );
    expect(goodFixture.allowed).toBe(true);

    // Negated phrasing must be allowed
    expect(gate("Shipped and verified live; nothing unverified.").allowed).toBe(true);
    expect(gate("All checks passed with no unverified parts.").allowed).toBe(true);
    expect(gate("Zero unverified changes remain.").allowed).toBe(true);
    expect(gate("Nothing is unverified.").allowed).toBe(true);
  });

  it("allows delivered research reporting limits of public evidence (tv incident my3r6e6i-ab8fd51a)", () => {
    // Two completed read-only reviews on tv were refused only because their
    // findings state that external subjects remain unverified in public data.
    expect(gate("Different physical rigs within Dartscribe remain unverified.").allowed).toBe(true);
    expect(
      gate(
        "Playback availability, actual camera viewpoint, arm visibility and individual release frames remain unverified.",
      ).allowed,
    ).toBe(true);
    expect(gate("Its internal columns remain unverified.").allowed).toBe(true);
    // The author's own work product left unverified still refuses.
    expect(gate("The deploy remains unverified.").allowed).toBe(false);
    expect(gate("My change is unverified.").allowed).toBe(false);
  });

  it("distinguishes a missing historical reply from current outcome proof", () => {
    // Current outcome verified, historical reply missing: settles.
    expect(
      gate(
        "Current path lookup was requested and independently verified from runtime configuration plus file metadata. The historical answer remains unverified. The current path is verified and there is no remaining blocker for the lookup.",
      ).allowed,
    ).toBe(true);
    expect(
      gate(
        "The historical answer remains unverified. The current path is verified and there is no remaining blocker for the lookup.",
      ).allowed,
    ).toBe(true);

    // The requested deliverable itself unverified still refuses.
    expect(gate("The requested path remains unverified.").allowed).toBe(false);
    expect(gate("The current path remains unverified.").allowed).toBe(false);
    expect(gate("The lookup result remains unverified.").allowed).toBe(false);
    // Historical reply missing with no current proof in the message refuses.
    expect(gate("The historical answer remains unverified.").allowed).toBe(false);
  });

  it("allows read-only 'could not verify' findings, refuses unverified own implementation", () => {
    // Historical/external evidence the author could not establish is the result.
    expect(
      gate("I could not verify the historical deployment date from the available records.").allowed,
    ).toBe(true);
    expect(gate("Some historical evidence remains unresolved.").allowed).toBe(true);
    expect(gate("Historical evidence is unverified in public sources.").allowed).toBe(true);
    expect(gate("I could not verify whether the old claim was true.").allowed).toBe(true);

    // The author's own implementation left without verification still refuses.
    expect(gate("I shipped the fix but could not verify it in production.").allowed).toBe(false);
    expect(gate("I could not verify the migration in production.").allowed).toBe(false);
    expect(gate("The implementation remains unresolved.").allowed).toBe(false);
    expect(gate("The migration remains unresolved.").allowed).toBe(false);
  });

  it("does not count quoted wording as the author's own unverified claim", () => {
    // Thread mcp:2e21a064 quotes the gate phrase while describing the false
    // positive it fixed; its own work is pushed.
    expect(
      gate(
        'I fixed the false positive where the gate reported "unverified deployments unknown" for completed threads. The fix is pushed.',
      ).allowed,
    ).toBe(true);
    expect(
      gate(
        'The old message said "the deployment remains unverified"; that wording was the bug report, not my claim. My fix is pushed and verified.',
      ).allowed,
    ).toBe(true);
    expect(gate("‘unverified deployments unknown’ was the quoted gate output.").allowed).toBe(true);

    // The same wording unquoted is the author's claim and still refuses.
    expect(gate("The deployment remains unverified.").allowed).toBe(false);
    expect(gate("I shipped the fix but could not verify it in production.").allowed).toBe(false);
  });

  it("allows a report that quotes gate strings and identifiers in code spans", () => {
    // 2026-12-26: a verified-ancestry report quoted the gate's own reason
    // string and identifier, plus another thread's refusal, and the gate
    // read the quotes as the author's own unverified claim.
    const report = gate(
      "Verified live on deployed rev `03af318`: `a8fb893fe98` and `0a99aa145b7` are all ancestors of `03af318`, and `strings` on the live `t3` binary confirms `openUnverifiedSentence` and `latest message leaves work unverified`. " +
        'Live settle gate on another thread refused with `latest message leaves work unverified: "- A pool test pins both halves, but it is compiled only here: this session has no working Chrome, so the browser half is unverified."` ' +
        "Blockers: none.",
      0,
    );
    expect(report.allowed).toBe(true);
    // The same words as the author's own unquoted claim still refuse,
    // including when other code spans surround the claim.
    expect(gate("Verified live. The browser half is unverified.").allowed).toBe(false);
    expect(gate("`strings` confirms the fix; the browser half is unverified.").allowed).toBe(false);
  });
});
