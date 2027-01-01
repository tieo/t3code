// Evidence gate for automatic and agent-requested settlement: a finished run
// is not proof the work shipped. Verified evidence overrides the softer
// signals, never an explicit not-done statement; a manual user settle bypasses.

export type SettlementEvidence = {
  /** A pull request linked to this thread merged (or the branch shipped through one). */
  readonly mergedPullRequest?: boolean;
  /** The caller verified the work commit is an ancestor of the default branch. */
  readonly mainCommitVerified?: boolean;
  /** A deployed revision was recorded for this thread's work. */
  readonly deployedRevRecorded?: boolean;
  /**
   * Owner/reviewer reference: waives partial, branch-only, and optional-detail
   * refusals. Explicit not-done, relay promises, and requested-scope work never waive.
   */
  readonly escalationRef?: string;
};

export type SettlementRefusalKind = "not-done" | "partial" | "branch-only" | "relay-promise";

export type SettlementRefusal = {
  readonly kind: SettlementRefusalKind;
  readonly reason: string;
};

export type SettlementGateResult = {
  readonly allowed: boolean;
  readonly refusals: ReadonlyArray<SettlementRefusal>;
};

const sentenceSplit = /(?<=[.!?;])\s+|\n+/u;

// Explicit not-done: no evidence overrides these.
const hardNotDone: ReadonlyArray<RegExp> = [
  /\bnot\s+done\b/iu,
  /\b(?:stays?|remains?|will stay|is still|still)\s+open\b/iu,
  /\bverification\s+(?:is\s+)?(?:still\s+)?(?:pending|partly|partial|incomplete|unfinished)\b/iu,
  /\bpartly\s+done\b/iu,
  /\bcommit\s+once\b[^.!?\n]*\breports?\b/iu,
  /\blast\s+check\s+reports?\b/iu,
  /\bnothing\s+(?:is\s+)?deployed\b/iu,
  /\bnot\s+(?:yet\s+)?deployed\b/iu,
  /\bwill\s+deploy\b[^.!?\n]*(?:once|when|after|later)\b/iu,
];

// Partial verification: waived only by recorded deployed/main evidence.
const partialVerification: ReadonlyArray<RegExp> = [
  /\bonly\s+test[-\s]verified\b/iu,
  /\btest[-\s]verified\s+only\b/iu,
  /\bmostly\s+(?:done|verified|working)\b/iu,
  /\bpartly\s+verified\b/iu,
  /\bpartially\s+(?:done|verified|complete)\b/iu,
  /\bno\s+\w+\s+on\s+(?:nasx\d+|pc\d+|the\s+\w+\s+host)\b/iu,
  /\b(?:host|machine|laptop|instance|provider|binary)\s+unreachable\b/iu,
  /\bunreachable\s+(?:the\s+)?whole\s+(?:session|time)\b/iu,
  /\binstance\s+disabled\b/iu,
  /\bchecks?\s+(?:still\s+)?running\b[^.!?\n]*(?:will|once|when)\b/iu,
];

// Relay promise: completion rests on another thread/session's future or gated work.
// A past-tense already-landed prerequisite by another session is evidence, not a
// promise: "Another session landed the equivalent fix meanwhile" in a done report
// must not refuse. Only future/gated forms (will, promised, going to, has to,
// pending) count.
const relayPromise: ReadonlyArray<RegExp> = [
  /\bin\s+(?:the\s+)?release\s+gate\b/iu,
  /\b(?:another|other|that)\s+(?:thread|session)\b[^.!?\n]*(?:will|promis\w*|going\s+to|has\s+to|needs?\s+to|must|pending|queued\s+to)\b/iu,
  /\bpromised\s+by\b/iu,
  /\bwill\s+be\s+(?:deployed|fixed|shipped|landed)\s+by\b/iu,
  /\bdepends?\s+on\s+(?:another|the)\s+(?:thread|session|rev)\b/iu,
  /\bsettles?\s+on\b[^.!?\n]*\bpromise\b/iu,
];

// Branch-only text claims: waived only by caller-verified main/merge evidence.
const branchOnlyText: ReadonlyArray<RegExp> = [
  /\bonly\s+on\s+(?:the\s+)?(?:side\s+)?branch\b/iu,
  /\bnot\s+(?:yet\s+)?on\s+(?:origin\/)?main\b/iu,
  /\b\d+\s+commits?\s+ahead\s+of\s+(?:origin\/)?main\b/iu,
  /\bcommit\b[^.!?\n]*\bonly\s+on\b/iu,
  /\bbranch[-\s]only\b/iu,
];

const deployedTextEvidence =
  /\b(?:deployed\s+(?:rev|revision)\s+\w{7,40}|live\s+proof\b[^.!?\n]*\bpass|verified\s+live\b[^.!?\n]*\bpass|ancestor\s+of\s+(?:origin\/)?main\b)/iu;

function sentencesOf(text: string): string[] {
  return text
    .split(sentenceSplit)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

function firstMatch(patterns: ReadonlyArray<RegExp>, sentences: string[]): string | null {
  for (const sentence of sentences) {
    const normalized = withoutCodeSpans(sentence);
    for (const pattern of patterns) {
      if (pattern.test(normalized)) return sentence;
    }
  }
  return null;
}

const remainsOpenPattern = hardNotDone[1]!;

/**
 * "Nothing remains open" says the opposite of the stays-open pattern it
 * contains. Negation is judged per match within its own clause, so a negated
 * clause never exempts a later positive clause in the same sentence.
 */
const clauseBoundary = /[,;:]|\b(?:but|however|except|although|though|and|or|so)\b/iu;

function remainsOpenMatchNegated(
  normalized: string,
  matchIndex: number,
  matchEnd: number,
): boolean {
  let clauseStart = 0;
  for (const boundary of normalized
    .slice(0, matchIndex)
    .matchAll(new RegExp(clauseBoundary.source, "giu"))) {
    clauseStart = boundary.index + boundary[0].length;
  }
  const prefix = normalized.slice(clauseStart, matchIndex);
  const after = normalized.slice(matchEnd);
  const suffixEnd = after.search(clauseBoundary);
  const suffix = suffixEnd === -1 ? after : after.slice(0, suffixEnd);
  return (
    /^\s*(?:[-•*]\s*)?(?:nothing|none|no)\b/iu.test(prefix) ||
    /\bno\s+longer\b/iu.test(prefix) ||
    (/\bnot\b/iu.test(prefix) && /\b(?:anymore|longer)\b/iu.test(suffix))
  );
}

function hardNotDoneSentence(sentences: string[]): string | null {
  for (const sentence of sentences) {
    const normalized = withoutCodeSpans(sentence);
    for (const pattern of hardNotDone) {
      if (!pattern.test(normalized)) continue;
      if (pattern === remainsOpenPattern) {
        const matches = [...normalized.matchAll(new RegExp(pattern.source, "giu"))];
        const allNegated = matches.every((match) =>
          remainsOpenMatchNegated(normalized, match.index, match.index + match[0].length),
        );
        if (matches.length > 0 && allNegated) continue;
      }
      return sentence;
    }
  }
  return null;
}

const clearedBlockerLabel =
  /^(?:[-•]\s*)?(?:(?:open|remaining|active|current|known)\s+)?blockers?\s*:\s*(?:none(?:\s+(?:remaining|left|found|observed|identified|open|active))?|no\s+(?:open\s+|remaining\s+|active\s+)?blockers?|nothing|nil|n\/a|0|zero|-+)\s*[.!?]*$/iu;

const contrastingClause = /\b(?:but|however|except|although|though)\b/iu;

const absentOrClearedBlocker: ReadonlyArray<RegExp> = [
  /\b(?:no|zero|0|without(?:\s+any)?)\s+(?:(?:open|remaining|active|current|known|further|other|unresolved|outstanding|new|real)\s+)*blockers?\b/iu,
  /\bblockers?\s*:\s*(?:none(?:\s+(?:remaining|left|found|observed|identified|open|active))?|zero|0|n\/a|nil|nothing)\b(?:\s*[.!?]|\s*$)/iu,
  /\b(?:not\s+a|no\s+longer\s+a)\s+blocker\b/iu,
  /\bblocker[-\s]free\b/iu,
  /\bfree\s+of\s+(?:any\s+)?blockers?\b/iu,
  /\b(?:resolved|cleared|fixed|lifted|handled|removed|closed|addressed|gone|eliminated)\b/iu,
];

// Matching text without quoted spans: quoted gate output, identifiers, and
// other threads' refusals are mentions, not this author's claims.
const withoutCodeSpans = (sentence: string) =>
  sentence
    .replace(/`[^`]*`/gu, "")
    .replace(/"[^"\n]*"/gu, "")
    .replace(/“[^”\n]*”/gu, "")
    .replace(/«[^»\n]*»/gu, "")
    .replace(/(^|[\s:(])'[^'\n]{2,}?'(?=[\s,.;:!?)]|$)/gu, "$1")
    .replace(/[*_`]+/gu, "")
    .trim();

const authorWorkNoun =
  /\b(?:half|halves|parts?|changes?|fix|patch|build|deploy(?:ment)?|server|browser|app|code|tests?|checks?|feature|implementation|migration|work)\b/iu;

/** A bare "Blockers:" heading labels the list that follows; it claims nothing by itself. */
const blockerHeading =
  /^(?:[-•]\s*)?(?:#{1,6}\s*)?(?:(?:open|remaining|active|current|known)\s+)?blockers?\s*:?\s*[.!?]*$/iu;

/** A following line stating the author's own work cannot proceed (not surveyed items). */
function authorBlockedStatement(normalized: string): boolean {
  if (/\b(?:i|we)\b[^.!?]*\b(?:cannot|can't|can not|unable|blocked)\b/iu.test(normalized)) {
    return true;
  }
  return (
    authorWorkNoun.test(normalized) &&
    /\b(?:blocked|cannot proceed|can't proceed|can not proceed|cannot finish|cannot ship)\b/iu.test(
      normalized,
    )
  );
}

/**
 * A blocker mention that describes behaviour or a delivered round, not the
 * author's remaining work: reporting-verb framing ("reports X as a blocker")
 * or a round-scoped note that remains unchanged. Author-blocked signals win.
 */
function descriptiveBlockerMention(normalized: string): boolean {
  if (authorBlockedStatement(normalized)) return false;
  if (
    /^(?:i |we )?forwarded\b/iu.test(normalized) &&
    /\b(?:findings|report|audit)\b/iu.test(normalized)
  ) {
    const remaining = normalized.replace(
      /\bmissing (?:an? )?(?:eta|estimate)\s*(?:\/|and|or)\s*(?:root )?blocker\b/giu,
      "",
    );
    if (!/\bblockers?\b/iu.test(remaining)) return true;
  }
  if (
    /\b(?:reports?|reported|treating|treats|treated|classifies|classified|marks|marked|flags|flagged|describes|described|counts|counted|lists|listed)\b[^.!?]*\bblockers?\b/iu.test(
      normalized,
    ) ||
    /\bas\s+a\s+blocker\b/iu.test(normalized)
  ) {
    return true;
  }
  return (
    /\b(?:from|in|since|of)\s+(?:round|pass|iteration|sprint|phase)\s+\d+\b/iu.test(normalized) &&
    /\b(?:remains unchanged|unchanged|still stands|still applies)\b/iu.test(normalized)
  );
}

/** A blocker counts only while open: explicit none/zero and resolved/cleared statements do not refuse. */
function openBlockerSentence(sentences: string[]): string | null {
  for (const [index, sentence] of sentences.entries()) {
    const normalized = withoutCodeSpans(sentence);
    if (!/\bblockers?\b/iu.test(normalized)) continue;
    if (clearedBlockerLabel.test(normalized)) continue;
    if (blockerHeading.test(normalized)) {
      // A read-only inventory may end in a bare Blockers heading over surveyed
      // items. Only a following line about the author's own work re-arms it.
      const ownBlocked = sentences
        .slice(index + 1)
        .find((following) => authorBlockedStatement(withoutCodeSpans(following)));
      if (ownBlocked === undefined) continue;
      return ownBlocked;
    }
    if (
      !contrastingClause.test(normalized) &&
      absentOrClearedBlocker.some((pattern) => pattern.test(normalized))
    ) {
      continue;
    }
    if (descriptiveBlockerMention(normalized)) continue;
    return sentence;
  }
  return null;
}

const negatedUnverified: ReadonlyArray<RegExp> = [
  /\b(?:nothing|none)\s+(?:(?:is|remains?|left)\s+)?unverified\b/iu,
  /\b(?:no|zero|0|without(?:\s+any)?)\s+(?:remaining\s+|open\s+|known\s+)?unverified\b/iu,
  /\b(?:not|no\s+longer)\s+unverified\b/iu,
];

const compileOnlyNotRun: ReadonlyArray<RegExp> = [
  /\b(?:compiled\s+only|only\s+compiled)\b/iu,
  /\bby\s+compiling(?:\s+it)?,?\s+not\s+(?:by\s+)?running\b/iu,
];

/**
 * Whether an "unverified" sentence is about the author's own work product.
 * External subjects ("its columns remain unverified") are research findings
 * (limits of public evidence), not the author's unfinished work.
 */
function isAuthorWorkUnverified(normalized: string): boolean {
  if (authorWorkNoun.test(normalized)) return true;
  if (/\b(?:my|our)\s+(?:\w+\s+){0,3}unverified\b/iu.test(normalized)) return true;
  if (/\b(?:i|we)\b[^.!?]*\bunverified\b/iu.test(normalized)) return true;
  if (/\b(?:shipped|pushed|deployed|implemented|fixed)\b/iu.test(normalized)) return true;
  return false;
}

const historicalReply =
  /\b(?:historical|previous|prior|earlier|original|past)\b[^.!?]*\b(?:answer|reply|response|result)\b/iu;
const deliverableUnverified =
  /\b(?:requested|current)\b[^.!?]*\bunverified\b|\bunverified\b[^.!?]*\b(?:requested|current)\b|\b(?:path|result|outcome|lookup)\b[^.!?]*\bunverified\b/iu;

/**
 * A missing historical reply is not missing current proof: with current-outcome
 * proof in the same message it settles; an unverified requested path still refuses.
 */
const externalEvidenceFrame =
  /\b(?:historical|old|previous|prior|earlier|public|records?|sources?|archives?|evidence|external|third[- ]party)\b/iu;

/**
 * First-person failure to verify the author's own work, or author work left
 * unresolved. "I could not verify X" about external/historical evidence is a
 * delivered research result; about shipped work it is unfinished verification.
 */
function authorWorkLeftUnverified(normalized: string): boolean {
  const shippedClaim = /\b(?:shipped|implemented|deployed|fixed|pushed|built|released)\b/iu.test(
    normalized,
  );
  const external = externalEvidenceFrame.test(normalized);
  const firstPersonNotVerified =
    /\b(?:i|we)\b[^.!?]*\b(?:could not|couldn't|cannot|can't|can not|unable to|did not)\b[^.!?]*\bverif/iu.test(
      normalized,
    );
  if (
    firstPersonNotVerified &&
    (authorWorkNoun.test(normalized) || shippedClaim) &&
    !(external && !shippedClaim)
  ) {
    return true;
  }
  return (
    /\bunresolved\b/iu.test(normalized) &&
    authorWorkNoun.test(normalized) &&
    !external &&
    !/\b(?:deploy(?:ment)?)\s+(?:date|time)\b/iu.test(normalized)
  );
}

const optionalUnverified = /\boptional\b[^.!?]*\bunverified\b|\bunverified\b[^.!?]*\boptional\b/iu;

/**
 * With an escalationRef, source evidence was reviewed by someone other than
 * this thread: an unverified OPTIONAL detail outside the requested scope
 * settles, while requested-scope and shipped-work sentences still refuse.
 */
function openUnverifiedSentence(
  sentences: string[],
  hasCurrentProof: boolean,
  waiveOptionalUnverified: boolean,
): string | null {
  for (const sentence of sentences) {
    const normalized = withoutCodeSpans(sentence);
    const optionalWaived =
      waiveOptionalUnverified &&
      optionalUnverified.test(normalized) &&
      !deliverableUnverified.test(normalized);
    if (!optionalWaived && authorWorkLeftUnverified(normalized)) return sentence;
    if (/\bunverified\b/iu.test(normalized)) {
      if (
        !contrastingClause.test(normalized) &&
        negatedUnverified.some((pattern) => pattern.test(normalized))
      ) {
        continue;
      }
      if (deliverableUnverified.test(normalized)) return sentence;
      if (optionalWaived) continue;
      if (historicalReply.test(normalized)) {
        if (hasCurrentProof) continue;
        return sentence;
      }
      if (!isAuthorWorkUnverified(normalized)) continue;
      return sentence;
    }
    if (compileOnlyNotRun.some((pattern) => pattern.test(normalized))) {
      return sentence;
    }
  }
  return null;
}

export function evaluateSettlementEvidence(input: {
  readonly latestAssistantText: string | null;
  /** Commits ahead of the default branch, or null when git could not be read. */
  readonly branchAheadOfDefault: number | null;
  readonly evidence?: SettlementEvidence;
}): SettlementGateResult {
  const refusals: SettlementRefusal[] = [];
  const text = input.latestAssistantText ?? "";
  const sentences = text === "" ? [] : sentencesOf(text);
  const evidence = input.evidence ?? {};
  const escalationRef = evidence.escalationRef?.trim() ?? "";
  const shipped =
    evidence.mergedPullRequest === true ||
    evidence.mainCommitVerified === true ||
    evidence.deployedRevRecorded === true ||
    escalationRef !== "" ||
    deployedTextEvidence.test(text);

  const hard = hardNotDoneSentence(sentences);
  if (hard !== null) {
    refusals.push({ kind: "not-done", reason: `latest message states not done: "${hard}"` });
  }
  const blocker = openBlockerSentence(sentences);
  if (blocker !== null) {
    refusals.push({
      kind: "not-done",
      reason: `latest message leaves a blocker open: "${blocker}"`,
    });
  }
  const hasCurrentProof =
    /\bindependently verified\b|\b(?:current|requested)\b[^.!?]*\bverified\b|\bverified\b[^.!?]*\b(?:current|requested)\b/iu.test(
      text,
    );
  const unverified = openUnverifiedSentence(sentences, hasCurrentProof, escalationRef !== "");
  if (unverified !== null) {
    refusals.push({
      kind: "not-done",
      reason: `latest message leaves work unverified: "${unverified}"`,
    });
  }
  const relay = firstMatch(relayPromise, sentences);
  if (relay !== null) {
    refusals.push({
      kind: "relay-promise",
      reason: `completion rests on another thread's promise: "${relay}"`,
    });
  }
  if (!shipped) {
    const partial = firstMatch(partialVerification, sentences);
    if (partial !== null) {
      refusals.push({
        kind: "partial",
        reason: `latest message reports partial verification without deployed evidence: "${partial}"`,
      });
    }
    const branchText = firstMatch(branchOnlyText, sentences);
    if (branchText !== null) {
      refusals.push({
        kind: "branch-only",
        reason: `latest message places the work only on a branch: "${branchText}"`,
      });
    }
  }
  // Git ahead-of-default is caller-read state, so only caller-verified
  // evidence waives it; a text claim of ancestry does not. An escalationRef
  // also waives it: the caller names who owns landing the commits.
  const branchShipped =
    evidence.mergedPullRequest === true ||
    evidence.mainCommitVerified === true ||
    escalationRef !== "";
  if (!branchShipped && input.branchAheadOfDefault !== null && input.branchAheadOfDefault > 0) {
    refusals.push({
      kind: "branch-only",
      reason: `branch carries ${input.branchAheadOfDefault} commit(s) not on the default branch and no merged pull request records shipping`,
    });
  }
  return { allowed: refusals.length === 0, refusals };
}

export function settlementRefusalReason(result: SettlementGateResult): string {
  return result.refusals.map((refusal) => refusal.reason).join("; ");
}
