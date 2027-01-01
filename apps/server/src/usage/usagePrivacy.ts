// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside a pure function.
import * as NodeCrypto from "node:crypto";

import type { UsageBucket, UsageSource, UsageSummary } from "@t3tools/contracts/usage";

/** Tells sources apart, and equal ones together, without saying where they are. */
const opaque = (value: string) =>
  NodeCrypto.createHash("sha256").update(value).digest("base64url").slice(0, 16);

const bareBucket = (bucket: UsageBucket): UsageBucket => ({
  day: bucket.day,
  ...(bucket.hourStart === undefined ? {} : { hourStart: bucket.hourStart }),
  provider: bucket.provider,
  model: bucket.model,
  ...(bucket.sourcePath === undefined ? {} : { sourcePath: opaque(bucket.sourcePath) }),
  ...(bucket.project === undefined ? {} : { project: opaque(bucket.project) }),
  totals: bucket.totals,
  costUsd: bucket.costUsd,
  ...(bucket.t3CostUsd === undefined ? {} : { t3CostUsd: bucket.t3CostUsd }),
  cacheSavingsUsd: bucket.cacheSavingsUsd,
  ...(bucket.pricedCachedInputTokens === undefined
    ? {}
    : { pricedCachedInputTokens: bucket.pricedCachedInputTokens }),
  ...(bucket.categoryCostUsd === undefined ? {} : { categoryCostUsd: bucket.categoryCostUsd }),
  ...(bucket.fastCostUsd === undefined ? {} : { fastCostUsd: bucket.fastCostUsd }),
  ...(bucket.ultrafastCostUsd === undefined ? {} : { ultrafastCostUsd: bucket.ultrafastCostUsd }),
  ...(bucket.speedPremiumUsd === undefined ? {} : { speedPremiumUsd: bucket.speedPremiumUsd }),
  costSource: bucket.costSource,
  records: bucket.records,
  unpricedRecords: bucket.unpricedRecords,
  ...(bucket.unpricedTokens === undefined ? {} : { unpricedTokens: bucket.unpricedTokens }),
  sessions: bucket.sessions,
});

const bareSource = ({ fingerprint, ...source }: UsageSource): UsageSource => ({
  fingerprint: {
    hostId: opaque(fingerprint.hostId),
    provider: fingerprint.provider,
    resolvedHomePath: opaque(fingerprint.resolvedHomePath),
    volumeId: opaque(fingerprint.volumeId),
    ...(fingerprint.physicalSourceId === undefined
      ? {}
      : { physicalSourceId: opaque(fingerprint.physicalSourceId) }),
  },
  status: source.status,
  scannedFiles: source.scannedFiles,
  skippedFiles: source.skippedFiles,
  malformedRecords: source.malformedRecords,
  distinctSessions: source.distinctSessions,
  // Messages can quote a path; the status already says that something is missing.
  message: null,
  ...(source.refreshing === undefined ? {} : { refreshing: source.refreshing }),
});

/**
 * The summary a server gives out when its details are off: project titles, agents, models and
 * numbers. Every field is listed here, so a field added to the contract stays home until someone
 * adds it on purpose.
 */
export const withoutUsageDetails = (summary: UsageSummary): UsageSummary => ({
  contractVersion: summary.contractVersion,
  readAt: summary.readAt,
  timeZone: summary.timeZone,
  sinceDay: summary.sinceDay,
  untilDay: summary.untilDay,
  buckets: summary.buckets.map(bareBucket),
  sources: summary.sources.map(bareSource),
  ...(summary.projects === undefined
    ? {}
    : { projects: summary.projects.map(({ key, title }) => ({ key: opaque(key), title })) }),
  ...(summary.sessions === undefined
    ? {}
    : {
        sessions: summary.sessions.map((session) => ({
          provider: session.provider,
          model: session.model,
          ...(session.sourcePath === undefined ? {} : { sourcePath: opaque(session.sourcePath) }),
          ...(session.project === undefined ? {} : { project: opaque(session.project) }),
          sessions: session.sessions,
          periods: session.periods,
        })),
      }),
  pricing: summary.pricing,
  scanDurationMs: summary.scanDurationMs,
  ...(summary.modelFilter === undefined ? {} : { modelFilter: summary.modelFilter }),
  ...(summary.accessRequests === undefined
    ? {}
    : { accessRequests: summary.accessRequests.map((request) => ({ ...request, paths: [] })) }),
  ...(summary.revision === undefined ? {} : { revision: summary.revision }),
  ...(summary.notModified === undefined ? {} : { notModified: summary.notModified }),
});
