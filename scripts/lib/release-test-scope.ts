import ts from "typescript-legacy";

// These modules are imported by unrelated workflows. Keep their entire importer
// set unless the diff is confined to a reviewed declaration boundary.
const provider = "packages/provider-core/src/server/ProviderAdapter.ts";
const usage = "packages/shared/src/usageLimits.ts";

export function reviewedScope(file: string, before: string, after: string) {
  const voice = file === provider;
  if (!voice && file !== usage) return;
  const outside = (source: string) => {
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    const omit: ts.Node[] = [];
    let found = false;
    for (const node of tree.statements) {
      if (voice && ts.isInterfaceDeclaration(node)) {
        if (node.name.text === "VoiceHistoryItem") omit.push(node);
        if (node.name.text === "ProviderAdapterSessionRuntime") {
          for (const member of node.members) {
            if (
              ts.isPropertySignature(member) &&
              member.questionToken &&
              member.name.getText(tree) === "startVoiceSession"
            ) {
              omit.push(member);
              found = true;
            }
          }
        }
      }
      if (
        !voice &&
        ts.isFunctionDeclaration(node) &&
        node.name?.text === "limitsNotice" &&
        node.body
      ) {
        omit.push(node.body);
        found = true;
      }
    }
    if (!found) return;
    let rest = source;
    for (const node of omit.reverse()) rest = rest.slice(0, node.pos) + rest.slice(node.end);
    return rest;
  };
  const unchanged = outside(before);
  if (unchanged === undefined || unchanged !== outside(after)) return;
  return voice ? "voice" : "usage";
}

export function criticalConsumer(scope: "voice" | "usage", file: string, source: string) {
  if (scope === "voice") {
    return (
      /\b(startVoiceSession|VoiceHistoryItem)\b/.test(source) ||
      /\/(ProviderAdapterRegistry|ProviderContinuationService|ProviderEventIngestor|CodexDriver)\./.test(
        file,
      )
    );
  }
  // Also keep account aggregation, recovery and widget coverage across clients.
  return (
    /\b(collectLimitAccounts|unshownFailedHubAccounts|collectProviderUsageLimits)\b/.test(source) ||
    /usageLimit|limitLabels|subscriptionUsageSnapshot|SeatUsageReadings/i.test(file) ||
    /(?:import|export)\s*\*[^;]*shared\/usageLimits|import\s*\([^)]*shared\/usageLimits/.test(
      source,
    )
  );
}
