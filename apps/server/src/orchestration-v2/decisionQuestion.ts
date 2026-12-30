const question =
  /^(?:is|are|should|does|did|have you|can we|how|why|when|who|where|what(?:[’']?s)?|which|can you|could you|would you|wie|warum|wann|wo|was)\b\s+\S/iu;
const promise =
  /\b(?:i|we)(?:['’]ll| will| am going to|['’]m going to| are going to|['’]re going to)\s+(?!(?:not|never|be (?:able|notified)|have to|need to|probably|maybe)\b)[a-z]+\b|\b(?:ich werde|wir werden)\s+\S/iu;
const underway =
  /^(?:(?:i['’]m|we['’]re|i am|we are)\s+)?(?:(?:now|next|meanwhile|then|also)[,:]?\s+)*(?:running|using|rendering|auditing|correcting|filing|cleaning|compiling|generating|measuring|wiring|rebasing|re-running|adding|applying|upgrading|switching|implementing|preparing|comparing|tracing|looking|pulling|fetching|moving|opening|rebuilding|deploying|saving|sending|editing|searching|removing|finding|replacing|patching|checking|writing|building|testing|starting|rerunning|installing|reading|committing|pushing|verifying|retrying|investigating|reviewing|fixing|updating)\s+\S/iu;
function isDecisionSentence(text: string): boolean {
  const sentence = text.trim().replace(/^([*_]{1,3})(.+\?)\1$/u, "$2");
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

const userDecisionHeading =
  /^(?:#{1,6}\s+)?(?:\*{1,3}|_{1,3})?(?:exact\s+)?(?:remaining\s+)?(?:blocker,\s*yours|decision\s+(?:for\s+you|you\s+need\s+to\s+make))\s*:/imu;

/** An explicit decision handoff, or a decision question answering the user directly. */
export function mayNeedDecisionCard(text: string, answersUser: boolean): boolean {
  const prose = text.replace(/^```[^\n]*\n[\s\S]*?^```[^\S\n]*$|^>.*$/gmu, "");
  return userDecisionHeading.test(prose) || (answersUser && isDecisionQuestion(prose));
}
