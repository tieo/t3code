import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import {
  BACKUP_MAIL_MARKER,
  backupDeliveryCommandId,
  decodeBackupMail,
} from "@t3tools/shared/backupMail";
import * as ByteSize from "effect/ByteSize";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CanRememberProjectApproval } from "../orchestration-v2/CommandPolicy.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";

const route = "/api/peer-link/backup-mail";
const receiptHeader = "x-t3-backup-receipt";

class BackupReceiptMismatch extends Schema.TaggedError<BackupReceiptMismatch>()(
  "BackupReceiptMismatch",
  { status: Schema.Number },
) {}

const batchSize = 8;
const requestDeadline = Duration.seconds(12);
const sweepInterval = Duration.seconds(45);
const inputSchema = Schema.Struct({
  inboxThreadId: ThreadId,
  messageId: MessageId.check(Schema.isPattern(/^[a-f0-9-]{36}$/)),
  envelope: Schema.String,
});

function backupDeliveryCommand(
  mail: NonNullable<ReturnType<typeof decodeBackupMail>>,
  messageId: MessageId,
): Extract<OrchestrationV2Command, { type: "message.dispatch" }> {
  return {
    type: "message.dispatch",
    commandId: backupDeliveryCommandId(mail.ref, messageId),
    threadId: mail.ref.threadId,
    messageId,
    text: mail.prompt,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    ...(mail.mode === "queue"
      ? { dispatchMode: { type: "queue_after_active" } }
      : { dispatchMode: { type: "start_immediately" }, deliveryIntent: mail.mode }),
  } as const;
}

const receiveBackupMail = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const denied = HttpServerResponse.empty({ status: 403 });
  if (
    request.headers.origin !== undefined ||
    managedCapabilityDenial(settings.managedPolicy, "linkedEnvironments") !== undefined
  )
    return denied;

  const caller = yield* auth.authenticateMcpClient(request, { renew: false }).pipe(Effect.option);
  if (
    caller._tag === "None" ||
    !caller.value.peerLink ||
    caller.value.access !== "full-access" ||
    caller.value.peerEnvironmentId === undefined
  )
    return denied;

  const input = yield* HttpServerRequest.schemaBodyJson(inputSchema).pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(1024 * 1024)),
    Effect.option,
  );
  if (input._tag === "None") return HttpServerResponse.empty({ status: 400 });

  const { inboxThreadId, messageId, envelope } = input.value;
  // A configured inbox is trusted to restore user-authored sends from its own link.
  const inboxEnvironmentId = caller.value.peerEnvironmentId;
  const configured = yield* settings.getSettings.pipe(Effect.option);
  if (
    configured._tag === "None" ||
    !configured.value.messageBackupInboxes?.some(
      (ref) => ref.environmentId === inboxEnvironmentId && ref.threadId === inboxThreadId,
    )
  )
    return denied;

  const environment = yield* ServerEnvironment.ServerEnvironment;
  const mail = decodeBackupMail(envelope);
  if (
    mail === null ||
    mail.ref.environmentId !== (yield* environment.getEnvironmentId) ||
    mail.prompt.trimStart().startsWith("/")
  )
    return HttpServerResponse.empty({ status: 400 });

  const threads = yield* ThreadManagement.ThreadManagementService;
  const command = backupDeliveryCommand(mail, messageId);
  if (!(yield* threads.hasReceipt(command.commandId))) {
    const loaded = yield* threads.getThreadShell(mail.ref.threadId).pipe(Effect.option);
    if (loaded._tag === "None" || loaded.value === null)
      return HttpServerResponse.empty({ status: 409 });

    const shell = loaded.value;
    if (
      shell.archivedAt !== null ||
      shell.pendingRuntimeRequest !== null ||
      shell.handoff?.state === "departing" ||
      shell.handoff?.state === "departed"
    )
      return HttpServerResponse.empty({ status: 503 });
  }

  const result = yield* threads
    .dispatch(command)
    .pipe(Effect.provideService(CanRememberProjectApproval, false), Effect.result);
  if (result._tag === "Failure") return HttpServerResponse.empty({ status: 409 });
  return HttpServerResponse.empty({ status: 204, headers: { [receiptHeader]: messageId } });
}).pipe(
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.void
      : Effect.logError("Backup receipt handler failed", {
          fingerprint: "backup-mail-receipt-handler",
          cause,
        }),
  ),
);

export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const services =
      yield* Effect.context<
        Exclude<Effect.Services<typeof receiveBackupMail>, HttpServerRequest.HttpServerRequest>
      >();
    return HttpRouter.add("POST", route, receiveBackupMail.pipe(Effect.provideContext(services)));
  }),
);

export const sendBackupMail = Effect.fn("BackupMail.send")(function* (
  peer: PeerLinks.ResolvedPeerLink,
  input: typeof inputSchema.Type,
) {
  const http = yield* HttpClient.HttpClient;
  return yield* http
    .execute(
      HttpClientRequest.post(peer.url + route).pipe(
        HttpClientRequest.bearerToken(peer.token),
        HttpClientRequest.bodyJsonUnsafe(input),
      ),
    )
    .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
});

interface HeldMailRow {
  readonly ordinal: number;
  readonly run_id: RunId;
  readonly message_id: MessageId;
  readonly envelope: string;
}

export const workerLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const links = yield* PeerLinks.PeerLinks;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const settings = yield* ServerSettings.ServerSettingsService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const self = yield* environment.getEnvironmentId;
    const cursor = new Map<ThreadId, { after: number; through: number }>();
    const reported = new Set<MessageId>();

    const forward = Effect.fn("BackupMail.forward")(function* (
      inboxThreadId: ThreadId,
      row: HeldMailRow,
    ) {
      const mail = decodeBackupMail(row.envelope);
      if (mail === null || mail.ref.environmentId === self) return;
      const peer = yield* links.resolve(mail.ref.environmentId);
      const response = yield* sendBackupMail(peer, {
        inboxThreadId,
        messageId: row.message_id,
        envelope: row.envelope,
      });

      if (response.status !== 204 || response.headers[receiptHeader] !== row.message_id)
        return yield* new BackupReceiptMismatch({ status: response.status });
      yield* threads.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make(`backup-delivered:${row.message_id}`),
        threadId: inboxThreadId,
        runId: row.run_id,
      });
      reported.delete(row.message_id);
    });

    const sweep = Effect.gen(function* () {
      const config = yield* settings.getSettings;
      for (const ref of config.messageBackupInboxes ?? []) {
        if (ref.environmentId !== self) continue;
        // Freeze the end of each pass so new arrivals cannot starve held rows from a prior pass.
        const position = cursor.get(ref.threadId) ?? {
          after: 0,
          through:
            (yield* sql<{ ordinal: number }>`
            SELECT ordinal FROM orchestration_v2_projection_runs
            WHERE thread_id = ${ref.threadId} AND status = 'queued'
            ORDER BY ordinal DESC LIMIT 1
          `)[0]?.ordinal ?? 0,
        };
        if (position.through === 0) continue;
        const rows = yield* sql<HeldMailRow>`
          SELECT run.ordinal, run.run_id, message.message_id,
                 json_extract(message.payload_json, '$.text') AS envelope
          FROM orchestration_v2_projection_runs AS run
          JOIN orchestration_v2_projection_messages AS message
            ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
           AND message.thread_id = run.thread_id
          WHERE run.thread_id = ${ref.threadId} AND run.status = 'queued'
            AND run.ordinal > ${position.after} AND run.ordinal <= ${position.through}
            AND json_extract(run.payload_json, '$.queueHoldReason') = 'backup'
            AND json_extract(run.payload_json, '$.queueHeld') = 1
            AND message.role = 'user' AND json_extract(message.payload_json, '$.createdBy') = 'user'
            AND instr(json_extract(message.payload_json, '$.text'), ${BACKUP_MAIL_MARKER}) > 0
          ORDER BY run.ordinal
          LIMIT ${batchSize}
        `;
        const last = rows.at(-1);
        if (rows.length === batchSize && last && last.ordinal < position.through) {
          cursor.set(ref.threadId, { after: last.ordinal, through: position.through });
        } else {
          cursor.delete(ref.threadId);
        }
        for (const row of rows) {
          yield* forward(ref.threadId, row).pipe(
            Effect.timeout(requestDeadline),
            Effect.catchCause(() => {
              if (reported.has(row.message_id)) return Effect.void;
              if (reported.size >= 256) reported.clear();
              reported.add(row.message_id);
              return Effect.logError("Backup mail remains queued after a delivery failure", {
                fingerprint: `backup-mail:${row.message_id}`,
                threadId: ref.threadId,
              });
            }),
          );
        }
      }
    });
    yield* sweep.pipe(
      Effect.catchCause(() =>
        Effect.logError("Could not read the backup mail queue", {
          fingerprint: "backup-mail-sweep",
        }),
      ),
      Effect.repeat(Schedule.spaced(sweepInterval)),
      Effect.forkScoped,
    );
  }),
);
