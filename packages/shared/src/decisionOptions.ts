import { safeDecodeURIComponent } from "./markdownLinks.ts";

/**
 * The local file a link names: an absolute path or a file URL, without query or fragment.
 * Anything else (a web address, a relative path) is no file this host can read.
 */
export function legacyMockFilePath(href: string): string | null {
  const bare = href.replace(/^file:\/\//i, "").replace(/[?#].*$/s, "");
  const decoded = safeDecodeURIComponent(bare);
  return /^(?:\/(?!\/)|[a-z]:[\\/])/i.test(decoded) && /\.html?$/i.test(decoded) ? decoded : null;
}
