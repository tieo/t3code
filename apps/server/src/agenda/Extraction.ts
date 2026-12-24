// Offsets use the same UTF-16 units as the source editor. No transcript text is stored.
export const extractionVersion = 3;
export const extractionLimit = 4096;
const spanLimit = 16;
type Candidate = {
  kind: "request" | "instruction" | "promise" | "decision";
  start: number;
  end: number;
};

const instruction =
  /^(?:(?:please|also|and|but|actually|just)\s+)*(?:always|never|do not|don['’]?t|stop|keep|avoid|only|instead|use|make sure|remember|from now on|in the future|i (?:prefer|never want|don[’']?t want|do not want)|you (?:must|should|shall)|we (?:must|should)|nicht|immer|niemals|bitte nicht)\b\s+\S/iu;
const request =
  /^(?:(?:also|and|but|actually|now|then|just|please|can you|could you|would you)\s+)*(?:add|allow|answer|apply|build|call|change|check|clean|close|commit|compare|continue|correct|create|delete|deploy|design|do|explain|extend|figure out|find|finish|fix|generate|get|give|help|implement|install|investigate|launch|list|look|make|merge|move|open|please|push|rank|read|remove|rename|replace|report|research|resolve|review|run|save|search|send|set|setup (?:a|the)|show|start|support|test|tell|try|update|verify|write|i (?:just )?(?:want|wanna|need|would like)|we (?:also )?(?:need|want)|let['’]s|bitte|mach|prüf|prüfe|zeig|zeige|kannst du|ich möchte|ich will)\b/iu;
const question =
  /^(?:is|are|should|does|did|have you|can we|how|why|when|who|where|what(?:[’']?s)?|which|can you|could you|would you|wie|warum|wann|wo|was)\b\s+\S/iu;
const promise =
  /\b(?:i|we)(?:['’]ll| will| am going to|['’]m going to| are going to|['’]re going to)\s+(?!(?:not|never|be (?:able|notified)|have to|need to|probably|maybe)\b)[a-z]+\b|\b(?:ich werde|wir werden)\s+\S/iu;
const underway =
  /^(?:(?:i['’]m|we['’]re|i am|we are)\s+)?(?:(?:now|next|meanwhile|then|also)[,:]?\s+)*(?:running|using|rendering|auditing|correcting|filing|cleaning|compiling|generating|measuring|wiring|rebasing|re-running|adding|applying|upgrading|switching|implementing|preparing|comparing|tracing|looking|pulling|fetching|moving|opening|rebuilding|deploying|saving|sending|editing|searching|removing|finding|replacing|patching|checking|writing|building|testing|starting|rerunning|installing|reading|committing|pushing|verifying|retrying|investigating|reviewing|fixing|updating)\s+\S/iu;
const nextAction =
  /^(?:now|next|then)[,:]?\s+(?:add|build|check|commit|compare|deploy|find|fix|install|open|pull|push|read|rebuild|remove|rerun|run|test|update|verify|write)\s+\S/iu;
// A status in a subordinate clause can be the subject of an active check.
const clauseBoundary = /[,()]|\b(?:whether|why|where|when|how|if|that|which|since|because)\b/iu;
const report =
  /\b(?:was|were|is|are|has|had|took|missed|failed|passed|finished|completed|returned|showed|found(?!\s+(?:during|on|in|by)\b)|in progress)\b/iu;
const conversationalLead = /^(?:(?:ok(?:ay)?|yeah|well|good|then|next)[,!]?\s+)+/iu;
const acknowledgement =
  /^(?:ok(?:ay)?|yes|no|thanks?|done|great|nice|sure|works|go ahead|sounds good|let['’]s go|do it|continue|please|ja|nein|danke)[.! ]*$/iu;

function classify(role: "user" | "assistant", text: string): Candidate["kind"] | undefined {
  if (role === "assistant") {
    if (promise.test(text)) return "promise";
    const announced = nextAction.test(text) && !/\b(?:you|your|yourself)\b/iu.test(text);
    if (!announced && !underway.test(text)) {
      // A turn that ends asking the user to decide is waiting on the user, not idle:
      // surface it as a decision candidate instead of dropping the question.
      return isDecisionSentence(text) ? "decision" : undefined;
    }
    if (text.endsWith("?") || /^running\s+(?:jobs?|tasks?|checks?|tests?)\s*:/iu.test(text)) return;
    const clause = text.split(clauseBoundary, 1)[0]!;
    if (report.test(clause) && !/^(?:i['’]m|we['’]re|i am|we are)\s/iu.test(text)) return;
    return "promise";
  }
  text = text.replace(conversationalLead, "");
  if (acknowledgement.test(text)) return;
  if (instruction.test(text)) return "instruction";
  if (request.test(text) || question.test(text) || (text.endsWith("?") && /\p{L}/u.test(text)))
    return "request";
}

/** One sentence that only asks the user to decide: a question with no work announced in it. */
function isDecisionSentence(text: string): boolean {
  const sentence = text.trim();
  if (!sentence.endsWith("?") || !/\p{L}/u.test(sentence)) return false;
  if (underway.test(sentence) || promise.test(sentence)) return false;
  return question.test(sentence) || /\byou\b/iu.test(sentence);
}

/**
 * Whether a finished turn's last word waits on a user decision: the final
 * sentence is a decision question and announces no work of its own.
 */
export function isDecisionQuestion(text: string): boolean {
  const sentences = text
    .trim()
    .split(/(?<=[.!?;])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  const last = sentences.at(-1);
  return last !== undefined && isDecisionSentence(last);
}

export function extractAgenda(role: "user" | "assistant", text: string) {
  const window = text.slice(0, extractionLimit);
  const spans: Candidate[] = [];
  let fence: string | undefined;
  const truncated = window.length < text.length;
  for (const line of window.matchAll(/[^\r\n]+/g)) {
    const body = line[0].trimStart();
    const marker = body.match(/^(?:`{3,}|~{3,})/)?.[0];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker.startsWith(fence)) fence = undefined;
      continue;
    }
    if (fence || /^(?:>|#{1,6}\s|\[T3 Code:|\[system\]|https?:\/\/)/i.test(body)) continue;
    // Mask quotations before segmenting so their punctuation cannot start a new action.
    const masked = line[0].replace(/"[^"]*"|“[^”]*”|\x60[^\x60]*\x60/gu, (match) =>
      "_".repeat(match.length),
    );
    let offset = 0;
    for (const boundary of masked.matchAll(/[.!?;](?=\s|$)|$/gu)) {
      const next = boundary.index + boundary[0].length;
      const part = masked.slice(offset, next);
      const base = offset;
      offset = next;
      const phrase = part.trim().replace(/^(?:[-*+]\s+|\d+[.)]\s+)/u, "");
      if (!phrase || /^["“‘'\x60]/u.test(phrase)) continue;
      const start = line.index + base + part.indexOf(phrase);
      const end = start + phrase.length;
      if (truncated && next === window.length && !boundary[0] && !/[\r\n]/u.test(text[next]!))
        continue;
      const kind = classify(role, phrase);
      if (!kind) continue;
      if (spans.length === spanLimit) return { spans, truncated: true };
      spans.push({ kind, start, end });
    }
  }
  return { spans, truncated };
}
