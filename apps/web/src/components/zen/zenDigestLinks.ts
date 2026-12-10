import type { ZenDigestPart } from "@t3tools/contracts";

/**
 * Each url once per card, where it belongs: on the option it is the listing of, else on the
 * first fact that names it, else in an answer's list of links. A later repeat loses its url, so
 * a fact never links to the page its option already opens.
 */
export function zenDedupeUrls(parts: ReadonlyArray<ZenDigestPart>): ReadonlyArray<ZenDigestPart> {
  const seen = new Set<string>();
  const claim = (url: string | undefined): boolean => {
    if (url === undefined || url.length === 0 || seen.has(url)) return false;
    seen.add(url);
    return true;
  };
  // Options first, so a shared url stays on the option.
  const withOptions = parts.map((part) => ({
    ...part,
    ...(part.options == null
      ? {}
      : {
          options: part.options.map((option) => (claim(option.url) ? option : stripUrl(option))),
        }),
  }));
  return withOptions.map((part) => ({
    ...part,
    facts: part.facts.map((fact) =>
      fact.url === undefined || claim(fact.url) ? fact : stripUrl(fact),
    ),
    ...(part.links === undefined ? {} : { links: part.links.filter((link) => claim(link.url)) }),
  }));
}

function stripUrl<T extends { readonly url?: string | undefined }>(value: T): Omit<T, "url"> {
  const { url: _dropped, ...rest } = value;
  return rest;
}
