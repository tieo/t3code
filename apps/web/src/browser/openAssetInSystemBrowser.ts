import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { reportClientError } from "@t3tools/client-runtime/errorReporting";
import { environmentBasePath, resolveEnvironmentUrl } from "@t3tools/shared/advertisedEndpoint";
import { isLocalLoopbackHost, isWildcardHost } from "@t3tools/shared/hostClassification";

import { openExternalUrl } from "~/localApi";

const signedAssetPath = /^\/api\/assets\/[\w-]+\.[\w-]+\/[^/]+$/;

export function systemBrowserAssetReference(
  rawUrl: string,
  httpBaseUrl: string | null,
): string | null {
  const url = URL.parse(rawUrl);
  const base = httpBaseUrl === null ? null : URL.parse(httpBaseUrl);
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password)
    return null;

  let pathname = url.pathname;
  if (base?.origin === url.origin) {
    const prefix = environmentBasePath(base.pathname).slice(0, -1);
    if (prefix && pathname.startsWith(`${prefix}/`)) pathname = pathname.slice(prefix.length);
    else if (prefix && !isLocalLoopbackHost(url.hostname) && !isWildcardHost(url.hostname))
      return null;
  } else if (!isLocalLoopbackHost(url.hostname) && !isWildcardHost(url.hostname)) {
    return null;
  }
  return signedAssetPath.test(pathname) ? `${pathname}${url.search}${url.hash}` : null;
}

export async function openAssetInSystemBrowser(input: {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string | null;
  readonly assetUrl: () => string | null | Promise<string | null>;
}): Promise<boolean> {
  let reason = "system-browser";
  try {
    await openExternalUrl(async () => {
      reason = "asset-grant";
      const source = await input.assetUrl();
      if (source === null) throw new Error();
      reason = "environment-route";
      const reference = systemBrowserAssetReference(source, input.httpBaseUrl);
      if (reference === null || input.httpBaseUrl === null) throw new Error();
      const destination = resolveEnvironmentUrl(input.httpBaseUrl, reference).href;
      reason = "asset-request";
      const response = await fetch(destination, {
        method: "HEAD",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        reason = `asset-http-${response.status}`;
        throw new Error();
      }
      reason = "system-browser";
      return destination;
    });
    return true;
  } catch {
    reportClientError(
      {
        kind: "system-browser-asset-unavailable",
        // oxlint-disable-next-line t3code/no-untranslated-copy -- diagnostic sent only to error intake
        message: "Could not open a preview asset in the system browser.",
        level: "warning",
        fingerprint: ["system-browser-asset-unavailable", reason],
        tags: { reason },
      },
      input.environmentId,
    );
    return false;
  }
}
