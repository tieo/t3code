import * as Equal from "effect/Equal";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import {
  chatAttachmentStableKey,
  createDeterministicAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../../attachmentStore.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as Digest from "effect/crypto/Digest";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as Models from "../../mcp/OrchestratorMcpService.ts";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../../mcp/delegatedTaskModes.ts";
import { forkParked } from "../../serverActivation.ts";
import * as PeerLinks from "../PeerLinks.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as PullProtocol from "./PullProtocol.ts";
import * as HttpClient from "effect/http/HttpClient";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { RuntimeMode, ProviderInteractionMode } from "@t3tools/contracts/providerPolicy";
import type { OrchestrationV2ThreadHandoff } from "@t3tools/contracts/orchestrationV2";
import { ThreadHandoffError } from "@t3tools/contracts/peerLink";
import { ThreadHandoffPullInput } from "@t3tools/contracts/rpc";

export class ThreadPull extends Context.Service<
  ThreadPull,
  {
    readonly pull: (
      input: ThreadHandoffPullInput,
    ) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/handoff/ThreadPull") {}

const Intent = Schema.Struct({
  input: ThreadHandoffPullInput,
  binding: Schema.String,
  continuation: Schema.optionalKey(
    Schema.Struct({
      handoffId: Schema.String,
      title: Schema.String,
      modelSelection: ModelSelection,
      runtimeMode: RuntimeMode,
      interactionMode: ProviderInteractionMode,
      continuationPrompt: Schema.String,
    }),
  ),
  step: Schema.Literals(["prepare", "abort", "complete"]),
});
type Intent = typeof Intent.Type;
const codec = Schema.fromJsonString(Intent);
const failed = () =>
  new ThreadHandoffError({
    reason: "failed",
    message: "The move could not be saved on this machine.",
  });
const { refused } = PullProtocol;

const make = Effect.gen(function* () {
  const hash = yield* PullProtocol.makeDigest;
  const crypto = yield* Digest.Digest;
  const scope = yield* Scope.Scope;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const imports = yield* ThreadImportService.ThreadImportService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const workspaces = yield* HandoffImport.HandoffImport;
  const owners = yield* PendingUploadOwners.PendingUploadOwners;
  const links = yield* PeerLinks.PeerLinks;
  const http = yield* HttpClient.HttpClient;
  const locks = yield* KeyedLock.make<string>();
  const directory = path.join(config.stateDir, "thread-pulls");
  const keyFor = (input: ThreadHandoffPullInput) =>
    hash(input.sourceEnvironmentId, input.threadId, input.turnItemId);
  const fileFor = (key: string) => path.join(directory, key + ".json");
  const save = Effect.fn("ThreadPull.save")(function* (intent: Intent) {
    const file = fileFor(yield* keyFor(intent.input));
    const json = yield* Schema.encodeEffect(codec)(intent);
    yield* fs.makeDirectory(directory, { recursive: true });
    yield* fs.writeFileString(file + ".tmp", json, { mode: 0o600 });
    yield* fs.rename(file + ".tmp", file);
  }, Effect.mapError(failed));
  const load = (key: string) =>
    fs
      .readFileString(fileFor(key))
      .pipe(Effect.flatMap(Schema.decodeEffect(codec)), Effect.mapError(failed));

  const checkModel = Effect.fn("ThreadPull.checkModel")(function* (
    selection: ModelSelection,
    cwd: string,
  ) {
    const provider = Models.withWorkspaceModels(yield* providers.getProviders, cwd).find(
      (p) => p.instanceId === selection.instanceId,
    );
    if (
      !provider ||
      !provider.models.some((m) => m.slug === selection.model) ||
      Models.providerConstraints(provider, (yield* adapters.list()).includes(selection.instanceId))
        .length > 0
    ) {
      return yield* refused("The selected provider or model is unavailable on this machine.");
    }
    yield* Models.validateModelOptions(provider, selection.model, selection.options).pipe(
      Effect.mapError((e) => refused(e.message)),
    );
    return provider;
  });

  const receive = Effect.fn("ThreadPull.receive")(function* (
    intent: Intent,
    data: Extract<PullProtocol.Header, { state: "package" }>,
    bytes: Buffer,
    repoRoot: string,
  ) {
    const { input } = intent;
    const { handoffId, bundle } = data;
    const source = {
      environmentId: input.sourceEnvironmentId,
      threadId: input.threadId,
      handoffId,
    };
    const targetId = yield* ThreadImportService.importedThreadId(crypto, source);
    const modelSelection = input.modelSelection ?? data.modelSelection;
    const provider = yield* checkModel(modelSelection, repoRoot);
    yield* refuseAgentModePick({
      callerRuntimeMode: data.runtimeMode,
      picked: modelSelection.options,
      descriptors: providerOptionDescriptors(provider),
      held: undefined,
    }).pipe(Effect.mapError((e) => refused(e.message)));
    const runtimeMode = yield* resolveRuntimeMode(data.runtimeMode, undefined, {
      modelSelection,
      supportedRuntimeModes: provider.supportedRuntimeModes,
    }).pipe(Effect.mapError((e) => refused(e.message)));
    const continuation = {
      handoffId,
      title: data.title,
      modelSelection,
      runtimeMode,
      interactionMode: data.interactionMode,
      continuationPrompt: data.continuationPrompt,
    };
    // A restart between the history write and continuation dispatch must replay the same command.
    yield* save({ ...intent, continuation });
    const messageAttachments: ChatAttachment[][] = [];
    let offset = bundle.sizeBytes;
    for (const [index, message] of data.messages.entries()) {
      const attachments: ChatAttachment[] = [];
      for (const a of message.attachments) {
        const content = bytes.subarray(offset, offset + a.sizeBytes);
        offset += a.sizeBytes;
        const id = createDeterministicAttachmentId(
          targetId,
          chatAttachmentStableKey(String(index), attachments.length, content),
        );
        if (!id) return yield* failed();
        const attachment = { ...a, id };
        const file = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
        if (!file) return yield* refused("An attachment type cannot be imported.");
        yield* fs.writeFile(file, content).pipe(Effect.mapError(failed));
        attachments.push(attachment);
      }
      messageAttachments.push(attachments);
    }
    const workspace = Effect.gen(function* () {
      const attachmentId = createPendingAttachmentId("bundle");
      const file = path.join(config.attachmentsDir, attachmentId + ".bundle");
      yield* fs.writeFile(file, bytes.subarray(0, bundle.sizeBytes)).pipe(Effect.mapError(failed));
      yield* owners.record(attachmentId, handoffId);
      return yield* workspaces
        .applyBundle({
          projectId: input.projectId,
          repoRoot,
          handoffId,
          uploadOwner: handoffId,
          fenced: false,
          bundle: { ...bundle, attachmentId },
        })
        .pipe(Effect.mapError((e) => refused(e.message)));
    });
    const imported = yield* imports
      .importThread({
        source,
        projectId: input.projectId,
        ...continuation,
        messages: data.messages,
        messageAttachments,
        workspace: () => workspace,
        linkOrigin: undefined,
      })
      .pipe(
        Effect.mapError((e) =>
          PullProtocol.isHandoffError(e)
            ? e
            : new ThreadHandoffError({ reason: "failed", message: e.message }),
        ),
      );
    if (imported.runId === null)
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: "The thread arrived but its continuation could not start.",
      });
  });

  const run = Effect.fn("ThreadPull.run")(function* (
    requested: ThreadHandoffPullInput,
    recovery: boolean,
  ) {
    const key = yield* keyFor(requested);
    const file = fileFor(key);
    const exists = yield* fs.exists(file).pipe(Effect.mapError(failed));
    if (recovery && !exists) return;
    const peer = yield* links
      .resolve(requested.sourceEnvironmentId)
      .pipe(Effect.mapError((e) => refused(e.message)));
    if (!peer.capabilities.threadHandoffPull)
      return yield* refused("Update the linked machine to pull a thread from it.");
    if (peer.link.access !== "full-access")
      return yield* refused("Moving this thread requires a full-access link.");
    const binding = yield* hash(peer.token);
    const intent: Intent = exists
      ? yield* load(key)
      : { input: requested, binding, step: "prepare" };
    const { input } = intent;
    if (
      intent.binding !== binding ||
      (yield* keyFor(input)) !== key ||
      input.projectId !== requested.projectId ||
      !Equal.equals(input.modelSelection, requested.modelSelection)
    )
      return yield* refused("The active move belongs to a different link, project or model.");
    const { sourceEnvironmentId, threadId, turnItemId, projectId } = input;
    const call = (step: PullProtocol.Request["step"], cursor?: number) =>
      PullProtocol.exchange(peer, {
        sourceEnvironmentId,
        threadId,
        turnItemId,
        projectId,
        step,
        ...(cursor === undefined ? {} : { cursor }),
      }).pipe(Effect.provideService(HttpClient.HttpClient, http));
    const remove = fs.remove(file, { force: true }).pipe(Effect.mapError(failed));
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.map(Option.getOrUndefined), Effect.mapError(failed));
    if (!exists) {
      if (!project || project.deletedAt !== null)
        return yield* refused("The destination project was not found.");
      if (input.modelSelection) yield* checkModel(input.modelSelection, project.workspaceRoot);
      yield* save(intent);
    }
    const here = yield* environment.getDescriptor;
    const finish = Effect.fn("ThreadPull.finish")(function* (reply: PullProtocol.Header) {
      if (reply.state === "aborted") {
        yield* remove;
        return yield* refused("The move was cancelled.");
      }
      if (reply.state !== "departed") return yield* failed();
      const targetId = yield* ThreadImportService.importedThreadId(crypto, {
        environmentId: sourceEnvironmentId,
        threadId,
        handoffId: reply.handoffId,
      });
      const shell = yield* threads.getThreadShell(targetId).pipe(Effect.mapError(failed));
      if (
        reply.threadId !== targetId ||
        shell?.projectId !== projectId ||
        shell.linkOrigin !== undefined
      )
        return yield* refused("The handoff receipt does not match the local thread.");
      yield* remove;
      return {
        state: "departed" as const,
        threadId: targetId,
        handoffId: reply.handoffId,
        environmentId: here.environmentId,
        label: here.label,
      };
    });
    const { result } = yield* call(intent.step).pipe(
      Effect.tapError((e) => (!exists && e.reason === "refused" ? remove : Effect.void)),
    );
    if (result.state !== "ready") return yield* finish(result);
    if (intent.step !== "prepare") return yield* failed();
    const targetId = yield* ThreadImportService.importedThreadId(crypto, {
      environmentId: sourceEnvironmentId,
      threadId,
      handoffId: result.handoffId,
    });
    const previous = yield* threads.getThreadShell(targetId).pipe(Effect.mapError(failed));
    if (previous === null) {
      const received = yield* Effect.gen(function* () {
        if (!project || project.deletedAt !== null)
          return yield* refused("The destination project was not found.");
        const pkg = yield* call("export");
        if (pkg.result.state === "chunked" && pkg.result.handoffId === result.handoffId) {
          const chunked = pkg.result;
          const transcriptPath = path.join(directory, `${key}.ndjson`);
          yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.mapError(failed));
          yield* Effect.ensuring(
            Effect.gen(function* () {
              yield* PullProtocol.streamNdjsonChunksToFile({
                destinationPath: transcriptPath,
                fetchChunk: (cursor) =>
                  call("export-chunk", cursor).pipe(
                    Effect.flatMap((page) =>
                      page.result.state === "chunk" && page.result.handoffId === result.handoffId
                        ? Effect.succeed({
                            nextCursor: page.result.nextCursor,
                            done: page.result.done,
                            bytes: page.bytes,
                          })
                        : Effect.fail(failed()),
                    ),
                  ),
              });
              const streamedMessages: Array<{
                readonly role: "user" | "assistant";
                readonly text: string;
                readonly createdAt: string;
                readonly attachments: ReadonlyArray<ChatAttachment>;
              }> = [];
              yield* PullProtocol.readNdjsonFileLines(transcriptPath, (line) => {
                const parsed = JSON.parse(line) as {
                  readonly role?: "user" | "assistant";
                  readonly text?: string;
                  readonly createdAt?: string;
                };
                if (
                  (parsed.role === "user" || parsed.role === "assistant") &&
                  typeof parsed.text === "string" &&
                  typeof parsed.createdAt === "string"
                ) {
                  streamedMessages.push({
                    role: parsed.role,
                    text: parsed.text,
                    createdAt: parsed.createdAt,
                    attachments: [],
                  });
                }
              });
              return yield* receive(
                intent,
                {
                  state: "package",
                  handoffId: chunked.handoffId,
                  title: chunked.title,
                  modelSelection: chunked.modelSelection,
                  runtimeMode: chunked.runtimeMode,
                  interactionMode: chunked.interactionMode,
                  continuationPrompt: chunked.continuationPrompt,
                  messages: streamedMessages,
                  bundle: chunked.bundle,
                },
                pkg.bytes,
                project.workspaceRoot,
              );
            }),
            fs.remove(transcriptPath, { force: true }).pipe(Effect.ignore),
          );
          return;
        }
        if (pkg.result.state !== "package" || pkg.result.handoffId !== result.handoffId)
          return yield* failed();
        return yield* receive(intent, pkg.result, pkg.bytes, project.workspaceRoot);
      }).pipe(Effect.result);
      if (received._tag === "Failure") {
        // An uncertain write must never unlock the source. Recovery checks the local projection first.
        if (received.failure.reason === "refused") {
          yield* save({ ...intent, step: "abort" });
          const aborted = yield* call("abort");
          if (aborted.result.state === "aborted") yield* remove;
        }
        return yield* received.failure;
      }
    } else {
      if (
        previous.projectId !== projectId ||
        previous.linkOrigin !== undefined ||
        intent.continuation?.handoffId !== result.handoffId
      ) {
        return yield* refused("The existing thread does not match the approved move.");
      }
      const resumed = yield* imports
        .importThread({
          source: { environmentId: sourceEnvironmentId, threadId, handoffId: result.handoffId },
          projectId,
          ...intent.continuation,
          linkOrigin: undefined,
          messages: [],
          // Only replay an existing import. A failed projection read must not create an empty thread.
          workspace: () => Effect.fail(failed()),
        })
        .pipe(Effect.mapError(failed));
      if (resumed.runId === null)
        return yield* new ThreadHandoffError({
          reason: "failed",
          message: "The thread arrived but its continuation could not start.",
        });
    }
    yield* save({ input, binding, step: "complete" });
    return yield* finish((yield* call("complete")).result);
  });

  const pull: ThreadPull["Service"]["pull"] = Effect.fn("ThreadPull.pull")(function* (input) {
    const moved = yield* locks
      .withLock(yield* keyFor(input), run(input, false))
      .pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join));
    if (!moved) return yield* failed();
    return moved;
  });
  const recover = Effect.gen(function* () {
    if (!(yield* fs.exists(directory))) return;
    const files = yield* fs.readDirectory(directory);
    yield* Effect.forEach(
      files.filter((f) => /^[0-9a-f]{64}\.json$/.test(f)),
      (file) => {
        const key = file.slice(0, -5);
        return locks
          .withLock(
            key,
            Effect.gen(function* () {
              if (!(yield* fs.exists(fileFor(key)))) return;
              const intent = yield* load(key);
              if ((yield* keyFor(intent.input)) !== key) return yield* failed();
              yield* run(intent.input, true);
            }),
          )
          .pipe(Effect.ignoreCause({ log: true }));
      },
      { discard: true, concurrency: 2 },
    );
  }).pipe(Effect.ignoreCause({ log: true }));
  return ThreadPull.of({
    pull,
    start: Effect.fn("ThreadPull.start")(() =>
      forkParked(Stream.tick("30 seconds").pipe(Stream.runForEach(() => recover))),
    ),
  });
});
export const layer = Layer.effect(ThreadPull, make).pipe(Layer.provide(PendingUploadOwners.layer));
