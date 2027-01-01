import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATOR_MCP_WAIT_YIELD_NEXT,
  OrchestratorMcpFailure,
  type OrchestratorMcpEnvironmentLinksResult,
  OrchestratorMcpThreadSendResult,
  OrchestratorMcpThreadInterruptInput,
  OrchestratorMcpThreadInterruptResult,
  OrchestratorMcpThreadReadInput,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitInput,
  OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import type { OrchestrationV2LinkedSender } from "@t3tools/contracts/orchestrationV2";
import type { PeerLinkError } from "@t3tools/contracts/peerLink";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { runtimeModeRank } from "../mcp/delegatedTaskModes.ts";
import { assertNotLinked } from "../mcp/linkOrigin.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  DEFAULT_WAIT_TIMEOUT_MS,
  MAX_WAIT_TIMEOUT_MS,
  readCaller,
  unavailable,
  validateThreadWaitTimeoutMs,
} from "../mcp/threadAccess.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as LinkerOutbox from "./LinkerOutbox.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import type { PeerCallLimits } from "./PeerMcpClient.ts";

type Scope = McpInvocationContext.McpInvocationScope;

/**
 * Runs T3 MCP tools in a linked environment for an agent here. The tool's own
 * declaration checks the agent here first; the linked environment then holds
 * the call to the link's access, narrowed to the agent's modes, which every
 * forwarded call carries.
 */
export class PeerForwarding extends Context.Service<
  PeerForwarding,
  {
    /**
     * Runs `tool` in the linked environment `environmentId` with `params`. A
     * `t3_thread_wait` goes in pieces short enough to survive any route.
     */
    readonly call: <T extends Tool.Any>(
      scope: Scope,
      tool: T,
      environmentId: EnvironmentId,
      params: Tool.Parameters<T>,
    ) => Effect.Effect<Tool.Success<T>, OrchestratorMcpFailure>;
    /** `t3_thread_read` there; `answerWithinMs` tells that machine how long this side waits. */
    readonly readThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadReadInput,
      options?: { readonly answerWithinMs?: number },
    ) => Effect.Effect<OrchestratorMcpThreadReadResult, OrchestratorMcpFailure>;
    /** `t3_thread_interrupt` there. */
    readonly interruptThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadInterruptInput,
    ) => Effect.Effect<OrchestratorMcpThreadInterruptResult, OrchestratorMcpFailure>;
    /** `t3_thread_wait` there, bounded like a local wait. */
    readonly waitForThread: (
      scope: Scope,
      environmentId: EnvironmentId,
      input: OrchestratorMcpThreadWaitInput,
      questionCursor?: string,
    ) => Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>;
    /** The environments this one links to, as an agent sees them. */
    readonly links: (
      scope: Scope,
    ) => Effect.Effect<OrchestratorMcpEnvironmentLinksResult, OrchestratorMcpFailure>;
  }
>()("t3/peer/PeerForwarding") {}

/** What an agent hears when it names another machine while a managed policy turns links off. */
export const linkedEnvironmentsOff = new OrchestratorMcpFailure({
  code: "capability_denied",
  message:
    "Linked environments is turned off on this machine by its organization's policy, so no tool can act on another machine. Leave out environmentId to work here.",
});

/**
 * The next step for an agent whose machine is not in the list: without it, an
 * empty list reads as a dead end and agents go looking elsewhere, and an agent
 * looking for the machine it is on takes that one for unlinked.
 */
export const notListedHint = (hereLabel: string) =>
  `This machine, ${JSON.stringify(hereLabel)}, is left out: you are already running on it. Any other machine not listed is not linked yet: call t3_environment_link with a hint from the user's words.`;

/** The fields of an attachment that a carried upload needs; any others travel on unchanged. */
interface CarriedAttachment {
  readonly type: "image" | "file";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

const isRuntimeMode = Schema.is(RuntimeMode);
const PreparedUpload = Schema.Struct({ attachmentId: Schema.String, relativeUrl: Schema.String });
const NoResult = Schema.Struct({});
const decodeSendResult = Schema.decodeUnknownEffect(OrchestratorMcpThreadSendResult);

/** Marks an outbox row's id, so a send can read a queued message back by the id it was given. */
const OUTBOX_ID_PREFIX = "lo-";
const SENDER_TITLE_MAX_LENGTH = 200;

const linkStorageFailure = (error: PeerLinkError) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

/** The linked environment a call names, or nothing when it names this one. */
export const remoteTarget = (scope: Scope, environmentId: EnvironmentId | undefined) =>
  environmentId === scope.environmentId ? undefined : environmentId;

// Older peers reject beforePosition during parameter validation.
const BEFORE_POSITION_REFUSAL =
  /^Invalid parameters for tool 't3_thread_read': (?:Unknown arguments? (?:"[^"]+", )*"beforePosition"(?:, "[^"]+")*\. Accepted arguments: |Expected no excess property\s+at \["beforePosition"\])/;
export const refusesBeforePosition = (failure: {
  readonly code: string;
  readonly message: string;
}) => failure.code === "invalid_request" && BEFORE_POSITION_REFUSAL.test(failure.message);

/** A newest-page read, retried as the peer always served it when the peer refuses the cursor. */
const readNewestOrRetry = Effect.fn("PeerForwarding.readNewestOrRetry")(function* <A>(
  read: (args: unknown) => Effect.Effect<A, OrchestratorMcpFailure>,
  newest: unknown,
  params: unknown,
) {
  return yield* read(newest).pipe(Effect.catchIf(refusesBeforePosition, () => read(params)));
});

const make = Effect.gen(function* () {
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const links = yield* PeerLinks.PeerLinks;
  const crypto = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  // Optional so a build without the linked side's outbox keeps only links it holds itself.
  const linkerOutbox = yield* Effect.serviceOption(LinkerOutbox.LinkerOutbox);

  /**
   * The caller's own limits and thread, which travel with every forwarded call: the peer sees only the
   * link's credential, so a caller that may not control threads here is refused here. Work a
   * link started never uses this environment's links, since the peer would see this
   * environment's session instead of that link, and its fence could not hold.
   */
  const forwardingCaller = (scope: Scope) =>
    readCaller().pipe(
      Effect.tap((caller) => assertNotLinked(caller, "use this environment's links")),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );

  const randomId = random.randomBytes(12).pipe(
    Effect.map((bytes) => `${OUTBOX_ID_PREFIX}${Hex.encode(bytes)}`),
    Effect.orDie,
  );

  /**
   * Every caller here reaches the peer as the one link session, so a retry
   * key is scoped to its caller before it leaves: two agents here reusing a
   * key never collide there, and one agent retrying gets its first result.
   */
  const scopedRequestId = (namespace: string, clientRequestId: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(`${namespace}\n${clientRequestId}`)).pipe(
      Effect.map((digest) => `fwd:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  /**
   * The linked environment refuses a mode above the link's access too, but as
   * "broader than parent mode", which misleads when the parent here is broader.
   * A read-only link refuses the launch there with its own capability error,
   * and an expired one is left to say it expired.
   */
  const assertWithinLinkAccess = Effect.fn("PeerForwarding.assertWithinLinkAccess")(function* (
    environmentId: EnvironmentId,
    requested: unknown,
  ) {
    if (!isRuntimeMode(requested)) return;
    const link = yield* links.get(environmentId).pipe(Effect.mapError(linkStorageFailure));
    if (Option.isNone(link)) return;
    if (DateTime.isLessThanOrEqualTo(link.value.expiresAt, yield* DateTime.now)) return;
    const { label, access } = link.value;
    if (access === "read-only" || runtimeModeRank(requested) <= runtimeModeRank(access)) return;
    return yield* new OrchestratorMcpFailure({
      code: "runtime_mode_escalation_denied",
      message: `Linked environment "${label}" was linked with ${access} access, so work there cannot run in ${requested}. Omit runtimeMode to run it at a mode up to ${access}, or link it again with broader access.`,
    });
  });

  /**
   * An attachment's bytes live here (a pending upload or a stored file), so they go first to a
   * signed URL the peer issues and the attachment takes the peer's id; an id with no file here
   * is the peer's own and passes on. Nothing is sent unless every file arrived, and uploads
   * already made are discarded on failure.
   */
  const carryAttachments = Effect.fn("PeerForwarding.carryAttachments")(function* (
    environmentId: EnvironmentId,
    attachments: ReadonlyArray<CarriedAttachment>,
    limits: PeerCallLimits,
    sender: OrchestrationV2LinkedSender | undefined,
  ) {
    const uploaded: string[] = [];
    const callPeer = <S extends Schema.Decoder<unknown>>(
      tool: string,
      args: Record<string, unknown>,
      success: S,
    ) =>
      peers.call({
        environmentId,
        tool,
        arguments: args,
        limits,
        ...(sender === undefined ? {} : { sender }),
        success,
      });
    return yield* Effect.forEach(attachments, (attachment) =>
      Effect.gen(function* () {
        // Any attachment whose bytes live here — a pending upload or a stored file of a
        // message here — travels; an id with no file here is the peer's own and passes on.
        const path = resolveAttachmentPathById({
          attachmentsDir: config.attachmentsDir,
          attachmentId: attachment.id,
        });
        if (path === null) return attachment;
        const size = Number(
          (yield* fileSystem.stat(path).pipe(
            Effect.mapError(
              (cause) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: `The upload "${attachment.name}" cannot be read here, so nothing was sent: ${cause.message}`,
                }),
            ),
          )).size,
        );
        if (size !== attachment.sizeBytes) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `The upload "${attachment.name}" holds ${size} bytes but the attachment says ${attachment.sizeBytes}, so nothing was sent.`,
          });
        }
        const prepared = yield* callPeer(
          "t3_attachment_prepare_upload",
          {
            upload: {
              type: attachment.type,
              name: attachment.name,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
            },
          },
          PreparedUpload,
        );
        uploaded.push(prepared.attachmentId);
        yield* peers.upload({
          environmentId,
          relativeUrl: prepared.relativeUrl,
          bytes: fileSystem.stream(path),
          sizeBytes: size,
        });
        return { ...attachment, id: prepared.attachmentId };
      }),
    ).pipe(
      Effect.onError(() =>
        Effect.forEach(
          uploaded,
          (attachmentId) =>
            callPeer("t3_attachment_discard", { attachmentId }, NoResult).pipe(Effect.ignore),
          { discard: true },
        ),
      ),
    );
  });

  /** Tool and contract schemas are plain data: they encode and decode without services. */
  const forward = Effect.fn("PeerForwarding.forward")(function* <A>(
    scope: Scope,
    toolName: string,
    parameters: Schema.Top,
    success: Schema.Top,
    environmentId: EnvironmentId,
    params: unknown,
    questionCursor?: string,
    answerWithinMs?: number,
  ) {
    const { caller, limits } = yield* forwardingCaller(scope);
    const encoded = (yield* Schema.encodeUnknownEffect(parameters as Schema.Encoder<unknown>)(
      params,
    ).pipe(Effect.mapError(unavailable))) as Record<string, unknown>;
    // Fields this build does not know pass through verbatim: the target
    // validates with its own schema. Known fields keep the encoded form.
    const raw =
      typeof params === "object" && params !== null && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : {};
    for (const [key, value] of Object.entries(raw)) {
      if (key !== "environmentId" && value !== undefined && !(key in encoded)) encoded[key] = value;
    }
    const { environmentId: _target, ...args } = encoded;
    yield* assertWithinLinkAccess(environmentId, args.runtimeMode);
    if (typeof args.clientRequestId === "string") {
      args.clientRequestId = yield* scopedRequestId(scope.requestNamespace, args.clientRequestId);
    }
    // So a message sent there names the thread that sent it, even to a client that cannot reach here.
    const sender =
      caller === undefined
        ? undefined
        : {
            environmentId: scope.environmentId,
            threadId: caller.id,
            title: caller.title,
          };
    if (Array.isArray(args.attachments) && args.attachments.length > 0) {
      args.attachments = yield* carryAttachments(
        environmentId,
        args.attachments as ReadonlyArray<CarriedAttachment>,
        limits,
        sender,
      );
    }
    // A launch carries its first message's attachments nested, not at the top level.
    const initialMessage = args.initialMessage as
      | { attachments?: ReadonlyArray<CarriedAttachment> }
      | undefined;
    if (
      initialMessage !== null &&
      typeof initialMessage === "object" &&
      Array.isArray(initialMessage.attachments) &&
      initialMessage.attachments.length > 0
    ) {
      args.initialMessage = {
        ...initialMessage,
        attachments: yield* carryAttachments(
          environmentId,
          initialMessage.attachments,
          limits,
          sender,
        ),
      };
    }
    return yield* peers.call({
      environmentId,
      tool: toolName,
      questionCursor,
      arguments: args,
      limits,
      ...(sender === undefined ? {} : { sender }),
      ...(answerWithinMs === undefined ? {} : { answerWithinMs }),
      success: success as Schema.Decoder<A>,
    });
  });

  const readThread: PeerForwarding["Service"]["readThread"] = (
    scope,
    environmentId,
    input,
    options,
  ) =>
    forward<OrchestratorMcpThreadReadResult>(
      scope,
      "t3_thread_read",
      OrchestratorMcpThreadReadInput,
      OrchestratorMcpThreadReadResult,
      environmentId,
      input,
      undefined,
      options?.answerWithinMs,
    );

  const interruptThread: PeerForwarding["Service"]["interruptThread"] = (
    scope,
    environmentId,
    input,
  ) =>
    forward<OrchestratorMcpThreadInterruptResult>(
      scope,
      "t3_thread_interrupt",
      OrchestratorMcpThreadInterruptInput,
      OrchestratorMcpThreadInterruptResult,
      environmentId,
      input,
    );

  const waitForThread: PeerForwarding["Service"]["waitForThread"] = (
    scope,
    environmentId,
    input,
    questionCursor,
  ) =>
    forward<OrchestratorMcpThreadWaitResult>(
      scope,
      "t3_thread_wait",
      OrchestratorMcpThreadWaitInput,
      OrchestratorMcpThreadWaitResult,
      environmentId,
      {
        ...input,
        timeoutMs: Math.min(
          MAX_WAIT_TIMEOUT_MS,
          Math.max(1, input.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS),
        ),
      },
      questionCursor,
    );

  // While a policy turns links off, agents start nothing over them. Tasks already running there
  // keep following through readThread, waitForThread and interruptThread, so they still finish.
  const requireEnabled =
    links.disabled === undefined ? Effect.void : Effect.fail(linkedEnvironmentsOff);

  // Older peers page some cursorless reads forward; ask for the newest page, as a read here gets.
  const newestPage = (toolName: string, params: unknown) => {
    if (toolName !== "t3_thread_read") return undefined;
    const input = params as OrchestratorMcpThreadReadInput;
    return input.afterPosition === undefined && input.beforePosition === undefined
      ? { ...input, beforePosition: Number.MAX_SAFE_INTEGER }
      : undefined;
  };

  /**
   * `t3_thread_send` and `t3_thread_search` in the environment that linked this one, carried by
   * its own pull: this environment holds no credential for it, and it takes nothing else from here.
   */
  const callLinker = Effect.fn("PeerForwarding.callLinker")(function* (
    outbox: LinkerOutbox.LinkerOutbox["Service"],
    scope: Scope,
    toolName: string,
    environmentId: EnvironmentId,
    params: unknown,
  ) {
    const { caller } = yield* forwardingCaller(scope);
    if (toolName !== "t3_thread_send" && toolName !== "t3_thread_search") {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: `The environment that linked this one takes only t3_thread_send and t3_thread_search from here, not ${toolName}.`,
      });
    }
    if (caller === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "A message to the environment that linked this one is sent from a thread, so it can name who sent it.",
      });
    }
    const sender = { threadId: caller.id, title: caller.title.slice(0, SENDER_TITLE_MAX_LENGTH) };
    if (toolName === "t3_thread_search") {
      const { query, limit } = params as { query: string; limit?: number };
      const requestId = yield* randomId;
      const answered = yield* outbox.submit({
        environmentId,
        operation: "search",
        payload: { query, ...(limit === undefined ? {} : { limit }) },
        sender,
        requestId,
      });
      if (answered.state === "queued") {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message:
            "The environment that linked this one did not answer the search in time. Try again later.",
        });
      }
      return { currentThreadId: caller.id, matches: [], ...answered.result };
    }
    const input = params as {
      threadId: string;
      message: string;
      mode?: string;
      clientRequestId?: string;
    };
    const requestId =
      input.clientRequestId === undefined
        ? yield* randomId
        : input.clientRequestId.startsWith(OUTBOX_ID_PREFIX)
          ? input.clientRequestId
          : yield* scopedRequestId(scope.requestNamespace, input.clientRequestId).pipe(
              Effect.map((id) => `${OUTBOX_ID_PREFIX}${id}`),
            );
    const answered = yield* outbox.submit({
      environmentId,
      operation: "send",
      payload: {
        threadId: input.threadId,
        message: input.message,
        ...(input.mode === undefined ? {} : { mode: input.mode }),
      },
      sender,
      requestId,
    });
    if (answered.state === "queued") {
      return {
        state: "queued" as const,
        environmentId,
        messageId: answered.id,
        queued: answered.queued,
        message: `Queued: the environment that linked this one picks it up when it can, and nothing has reached the thread yet. To read its state later, call this tool again with clientRequestId "${answered.id}". Do not send the message again.`,
      };
    }
    return yield* decodeSendResult(answered.result).pipe(Effect.mapError(unavailable));
  });

  const passiveWait = Effect.fn("PeerForwarding.passiveWait")(function* (
    scope: Scope,
    environmentId: EnvironmentId,
    input: OrchestratorMcpThreadWaitInput,
  ) {
    const timeoutMs = yield* validateThreadWaitTimeoutMs(input.timeoutMs);
    const wait = waitForThread(scope, environmentId, { ...input, timeoutMs });
    if (scope.thread === undefined) return yield* wait;
    const instructions = yield* ThreadManagement.callerInstructions(
      threads,
      scope.thread.threadId,
    ).pipe(Effect.mapError(unavailable));
    const result = yield* Effect.raceFirst(
      wait.pipe(Effect.asSome),
      instructions.pipe(
        Stream.runHead,
        Effect.mapError(unavailable),
        Effect.flatMap((message) =>
          Option.isSome(message)
            ? Effect.succeed(Option.none<OrchestratorMcpThreadWaitResult>())
            : Effect.never,
        ),
      ),
    );
    if (Option.isSome(result)) return result.value;
    // Read the peer's current state so simultaneous completion wins. Only the passive RPC ends.
    const current = yield* waitForThread(scope, environmentId, { ...input, timeoutMs: 1 });
    return current.timedOut ? { ...current, next: ORCHESTRATOR_MCP_WAIT_YIELD_NEXT } : current;
  });

  const call: PeerForwarding["Service"]["call"] = (scope, tool, environmentId, params) => {
    const forwardTool = (
      args: unknown,
    ): Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure> =>
      forward(scope, tool.name, tool.parametersSchema, tool.successSchema, environmentId, args);
    const newest = newestPage(tool.name, params);
    const forwarded: Effect.Effect<
      Tool.Success<typeof tool>,
      OrchestratorMcpFailure
    > = tool.name === "t3_thread_wait"
      ? (passiveWait(
          scope,
          environmentId,
          params as OrchestratorMcpThreadWaitInput,
        ) as Effect.Effect<Tool.Success<typeof tool>, OrchestratorMcpFailure>)
      : newest === undefined
        ? forwardTool(params)
        : readNewestOrRetry(forwardTool, newest, params);
    // A machine this environment holds a link to is reached through it; one that only linked this
    // environment is reached through its outbox.
    const viaLinker = Option.isNone(linkerOutbox)
      ? undefined
      : links.get(environmentId).pipe(
          Effect.mapError(linkStorageFailure),
          Effect.flatMap((link) =>
            Option.isSome(link)
              ? Effect.undefined
              : linkerOutbox.value
                  .isLinker(environmentId)
                  .pipe(Effect.map((is) => (is ? linkerOutbox.value : undefined))),
          ),
        );
    return Effect.andThen(
      requireEnabled,
      viaLinker === undefined
        ? forwarded
        : viaLinker.pipe(
            Effect.flatMap((outbox) =>
              outbox === undefined
                ? forwarded
                : (callLinker(outbox, scope, tool.name, environmentId, params) as Effect.Effect<
                    Tool.Success<typeof tool>,
                    OrchestratorMcpFailure
                  >),
            ),
          ),
    );
  };

  const listLinks: PeerForwarding["Service"]["links"] = Effect.fn("PeerForwarding.listLinks")(
    function* (scope) {
      yield* forwardingCaller(scope);
      yield* requireEnabled;
      const listed = yield* links.list.pipe(Effect.mapError(linkStorageFailure));
      const linkers = Option.isNone(linkerOutbox) ? [] : yield* linkerOutbox.value.linkers;
      const held = new Set(listed.map((link) => link.environmentId));
      return {
        environmentId: scope.environmentId,
        links: [
          ...listed.map((link) => ({
            environmentId: link.environmentId,
            label: link.label,
            status: link.status,
            access: link.access,
            expiresAt: DateTime.formatIso(link.expiresAt),
            lastError: link.lastError,
          })),
          // The environment that linked this one: messages and thread search only, so no access level.
          ...linkers
            .filter((linker) => !held.has(linker.environmentId))
            .map((linker) => ({
              environmentId: linker.environmentId,
              label: linker.label,
              status: linker.answering ? ("reachable" as const) : ("unreachable" as const),
              access: "read-only" as const,
              expiresAt: DateTime.formatIso(linker.expiresAt ?? DateTime.makeUnsafe(0)),
              lastError: linker.accepting
                ? null
                : "It does not take messages from this environment: its user turns that on for this link in Settings → Linked environments.",
              via: "linker" as const,
              queued: linker.queued,
              accepting: linker.accepting,
            })),
        ],
        notListed: notListedHint((yield* environment.getDescriptor).label),
      };
    },
  );

  return PeerForwarding.of({
    call,
    readThread,
    interruptThread,
    waitForThread,
    links: listLinks,
  });
});

export const layer = Layer.effect(PeerForwarding, make);
