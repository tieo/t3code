import { extractMarkdownLinks, safeDecodeURIComponent } from "./markdownLinks.ts";

/**
 * Agents mark the option they would pick with "(Recommended)" at the end of its label, with the
 * certainty when they give one: "Wait for the reset (Recommended, 80 %)". Only that mark counts as
 * a recommendation; an option without it is shown as offered.
 */
const RECOMMENDED_MARK = /\s*\((?:recommended|empfohlen)(?:\s*[,:;]\s*(\d{1,3})\s*%)?\)\s*$/i;

export interface ZenOptionLabel {
  readonly label: string;
  readonly recommended: boolean;
  /** Percent, or null when the agent gave no certainty. */
  readonly certainty: number | null;
}

export function readOptionLabel(label: string): ZenOptionLabel {
  const match = RECOMMENDED_MARK.exec(label);
  if (match === null) return { label, recommended: false, certainty: null };
  const percent = match[1] === undefined ? null : Number.parseInt(match[1], 10);
  return {
    label: label.slice(0, match.index).trimEnd() || label,
    recommended: true,
    certainty: percent !== null && percent >= 0 && percent <= 100 ? percent : null,
  };
}

const HTML_HREF = /\.html?(?:[?#]|$)/i;

/** Whether a Markdown link on a decision names an .html page for one of its options. */
export function isLegacyMockLink(link: { readonly label: string; readonly href: string }) {
  return HTML_HREF.test(link.href);
}

/**
 * The local file a link names: an absolute path or a file URL, without query or fragment.
 * Anything else (a web address, a relative path) is no file this host can read.
 */
export function legacyMockFilePath(href: string): string | null {
  const bare = href.replace(/^file:\/\//i, "").replace(/[?#].*$/s, "");
  const decoded = safeDecodeURIComponent(bare);
  return /^(?:\/(?!\/)|[a-z]:[\\/])/i.test(decoded) && /\.html?$/i.test(decoded) ? decoded : null;
}

/**
 * The page each option of a decision card names in its text as a Markdown link whose label is
 * the option's (ignoring the Recommended mark): the first such link wins. Options without a
 * link are left out.
 */
export function legacyMockLinks(
  text: string,
  options: ReadonlyArray<string>,
): ReadonlyArray<{ readonly index: number; readonly href: string }> {
  const links = extractMarkdownLinks(text).filter(isLegacyMockLink);
  return options.flatMap((option, index) => {
    const wanted = readOptionLabel(option).label;
    const link = links.find((candidate) => readOptionLabel(candidate.label).label === wanted);
    return link === undefined ? [] : [{ index, href: link.href }];
  });
}
