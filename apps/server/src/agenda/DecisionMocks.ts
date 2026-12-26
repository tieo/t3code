import { legacyMockFilePath } from "@t3tools/shared/decisionOptions";
import {
  clampHtmlRenderHeight,
  HTML_RENDER_MEASURE_FONTS,
  htmlRenderTheme,
  htmlRenderThemeFragment,
} from "@t3tools/shared/htmlRender";
import { T3_CODE_DARK_THEME_COLORS } from "@t3tools/shared/themePalettes";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { createAttachmentId, resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as HeadlessChrome from "../htmlRender/headlessChrome.ts";
import { makeBrowserLauncher, makePageReader, preparePage } from "../htmlRender/HtmlRender.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import type { DecisionMock } from "@t3tools/contracts/infoItems";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";

export class DecisionMocksStorageError extends Schema.TaggedError<DecisionMocksStorageError>()(
  "DecisionMocksStorageError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not ${this.operation} for the decision mocks.`;
  }
}

export class DecisionMocksNotFoundError extends Schema.TaggedError<DecisionMocksNotFoundError>()(
  "DecisionMocksNotFoundError",
  { entryId: Schema.String, optionId: Schema.String },
) {
  override get message(): string {
    return `No mock was recorded for option ${this.optionId} of ${this.entryId}.`;
  }
}

/** One option of a decide entry as the assistant derived it: its id, label and the link its message gave it. */
export interface MockOption {
  readonly id: string;
  readonly label: string;
  /** Exactly as the session wrote it: a local .html path or a URL. */
  readonly href?: string | undefined;
}

const THUMBNAIL_WIDTH = 800;
const THUMBNAIL_TIMEOUT = "15 seconds";
const THUMBNAIL_THEME = htmlRenderThemeFragment(
  htmlRenderTheme(T3_CODE_DARK_THEME_COLORS, "dark", HTML_RENDER_MEASURE_FONTS),
);

const errorReason = (cause: unknown) =>
  typeof cause === "object" &&
  cause !== null &&
  "message" in cause &&
  typeof cause.message === "string"
    ? cause.message
    : "The page could not be read.";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const previewBrowser = yield* PreviewBrowser.PreviewBrowser;
  const readPageFile = yield* makePageReader;
  const launching = yield* makeBrowserLauncher;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  >();
  const storageError = (operation: string) => (cause: unknown) =>
    new DecisionMocksStorageError({ operation, cause });

  const attachmentFile = (attachmentId: string) =>
    resolveAttachmentPathById({ attachmentsDir: config.attachmentsDir, attachmentId });

  const storePath = (threadId: ThreadId, extension: "html" | "png") => {
    const attachmentId = createAttachmentId(threadId, extension);
    const filePath =
      attachmentId === null
        ? null
        : resolveAttachmentRelativePath({
            attachmentsDir: config.attachmentsDir,
            relativePath: `${attachmentId}.${extension}`,
          });
    return attachmentId === null || filePath === null ? null : { attachmentId, filePath };
  };

  // A mock is complete without its picture: any failure here only leaves the thumbnail out.
  const thumbnail = Effect.fn("DecisionMocks.thumbnail")(function* (
    threadId: ThreadId,
    html: string,
  ) {
    const executable = yield* previewBrowser.installed;
    if (Option.isNone(executable)) return undefined;
    const target = storePath(threadId, "png");
    if (target === null) return undefined;
    const shot = yield* launching(executable.value, (noSandbox) =>
      HeadlessChrome.captureHtmlScreenshot({
        executable: executable.value,
        noSandbox,
        html,
        width: THUMBNAIL_WIDTH,
        urlFragment: THUMBNAIL_THEME,
        appearance: "dark",
      }).pipe(Effect.provideContext(services)),
    ).pipe(
      Effect.timeout(THUMBNAIL_TIMEOUT),
      Effect.tapError((cause) =>
        Effect.logWarning("Could not draw a decision mock thumbnail.", { cause }),
      ),
      Effect.option,
    );
    if (Option.isNone(shot)) return undefined;
    const written = yield* fileSystem
      .writeFile(target.filePath, Buffer.from(shot.value.png, "base64"))
      .pipe(
        Effect.tapError((cause) =>
          Effect.logWarning("Could not store a decision mock thumbnail.", { cause }),
        ),
        Effect.option,
      );
    return Option.isNone(written)
      ? undefined
      : { attachmentId: target.attachmentId, contentHeight: shot.value.contentHeight };
  });

  /** The page a local path names, copied into the thread's attachments; or why it could not be. */
  const store = Effect.fn("DecisionMocks.store")(function* (input: {
    readonly threadId: ThreadId;
    readonly title: string;
    readonly href: string;
    readonly localFiles: boolean;
  }): Effect.fn.Return<DecisionMock> {
    const filePath = legacyMockFilePath(input.href);
    if (filePath === null) {
      return {
        missing: input.href,
        reason: "The link is not a local .html file, so T3 does not store it.",
      };
    }
    if (!input.localFiles) {
      return {
        missing: input.href,
        reason: "The session that wrote this link has no file access on this server.",
      };
    }
    return yield* Effect.gen(function* () {
      const page = yield* readPageFile(filePath);
      const html = yield* preparePage(page, true).pipe(Effect.provideContext(services));
      const target = storePath(input.threadId, "html");
      if (target === null) {
        return { missing: input.href, reason: "The thread has no attachment folder." };
      }
      yield* fileSystem.writeFileString(target.filePath, html);
      const picture = yield* thumbnail(input.threadId, html);
      return {
        attachmentId: target.attachmentId,
        title: input.title.slice(0, 200),
        bytes: Buffer.byteLength(html),
        ...(picture === undefined
          ? {}
          : {
              height: clampHtmlRenderHeight(picture.contentHeight),
              thumbnailAttachmentId: picture.attachmentId,
            }),
      };
    }).pipe(
      // A missing, unreadable or oversized page is a fact about the option, never a failed entry.
      Effect.catch((cause) =>
        Effect.logWarning("Could not store a decision mock.", { href: input.href, cause }).pipe(
          Effect.as({ missing: input.href, reason: errorReason(cause) }),
        ),
      ),
    );
  });

  const discard = (attachmentIds: ReadonlyArray<string | null>) =>
    Effect.forEach(
      attachmentIds,
      (attachmentId) => {
        const filePath = attachmentId === null ? null : attachmentFile(attachmentId);
        return filePath === null
          ? Effect.void
          : fileSystem.remove(filePath, { force: true }).pipe(Effect.ignore);
      },
      { discard: true },
    );

  /**
   * Stores the mock each option links, once per (entry, option) and href: an option already
   * stored for its href is left alone, a changed href replaces only that option. A storage
   * failure leaves its option unrecorded, so the next call retries it. Returns how many options
   * were stored or recorded this time.
   */
  const ingest = Effect.fn("DecisionMocks.ingest")(
    function* (input: {
      readonly entryId: string;
      readonly threadId: ThreadId;
      readonly options: ReadonlyArray<MockOption>;
    }) {
      const [thread] = yield* sql<{ readonly runtimeMode: string }>`
        SELECT runtime_mode AS "runtimeMode" FROM orchestration_v2_projection_threads
        WHERE thread_id = ${input.threadId}`;
      // html_render reads a path only for a full-access thread; a link in chat grants no more.
      const localFiles = thread?.runtimeMode === "full-access";
      let ingested = 0;
      for (const option of input.options) {
        const href = option.href;
        if (href === undefined) continue;
        const [existing] = yield* sql<{
          readonly href: string;
          readonly attachmentId: string | null;
          readonly thumbnailAttachmentId: string | null;
        }>`SELECT href, attachment_id AS "attachmentId", thumbnail_attachment_id AS "thumbnailAttachmentId"
          FROM agenda_decision_mocks WHERE entry_id = ${input.entryId} AND option_id = ${option.id}`;
        if (existing?.href === href) continue;
        const mock = yield* store({
          threadId: input.threadId,
          title: option.label,
          href,
          localFiles,
        });
        const written = yield* sql`INSERT OR REPLACE INTO agenda_decision_mocks
          (entry_id, option_id, href, attachment_id, title, bytes, height, thumbnail_attachment_id, missing, reason)
          VALUES (${input.entryId}, ${option.id}, ${href},
            ${"attachmentId" in mock ? mock.attachmentId : null},
            ${"attachmentId" in mock ? mock.title : null},
            ${"attachmentId" in mock ? mock.bytes : null},
            ${"attachmentId" in mock ? (mock.height ?? null) : null},
            ${"attachmentId" in mock ? (mock.thumbnailAttachmentId ?? null) : null},
            ${"missing" in mock ? mock.missing : null},
            ${"missing" in mock ? mock.reason : null})`.pipe(
          Effect.as(true),
          Effect.catch((cause) =>
            Effect.logWarning("Could not record a decision mock; retrying at the next read.", {
              entryId: input.entryId,
              optionId: option.id,
              cause,
            }).pipe(
              Effect.andThen(
                discard(
                  "attachmentId" in mock
                    ? [mock.attachmentId, mock.thumbnailAttachmentId ?? null]
                    : [],
                ),
              ),
              Effect.as(false),
            ),
          ),
        );
        if (!written) continue;
        // The replaced page was this option's alone.
        if (existing !== undefined) {
          yield* discard([existing.attachmentId, existing.thumbnailAttachmentId]);
        }
        ingested += 1;
      }
      return { ingested };
    },
    Effect.mapError(storageError("store the mocks of a decision")),
  );

  /**
   * Runs the ingest again for an option whose mock is missing, from the link recorded for it, and
   * returns its new state. A stored mock is returned as it is, so a retry never replaces a page
   * that works.
   */
  const retry = Effect.fn("DecisionMocks.retry")(
    function* (input: { readonly entryId: string; readonly optionId: string }) {
      const read = sql<{
        readonly href: string;
        readonly attachmentId: string | null;
        readonly title: string | null;
        readonly bytes: number | null;
        readonly height: number | null;
        readonly thumbnailAttachmentId: string | null;
        readonly missing: string | null;
        readonly reason: string | null;
      }>`SELECT href, attachment_id AS "attachmentId", title, bytes, height,
          thumbnail_attachment_id AS "thumbnailAttachmentId", missing, reason
        FROM agenda_decision_mocks WHERE entry_id = ${input.entryId} AND option_id = ${input.optionId}`;
      const toMock = (row: {
        readonly href: string;
        readonly attachmentId: string | null;
        readonly title: string | null;
        readonly bytes: number | null;
        readonly height: number | null;
        readonly thumbnailAttachmentId: string | null;
        readonly missing: string | null;
        readonly reason: string | null;
      }): DecisionMock =>
        row.attachmentId !== null
          ? {
              attachmentId: row.attachmentId,
              title: row.title ?? "",
              bytes: row.bytes ?? 0,
              ...(row.height === null ? {} : { height: row.height }),
              ...(row.thumbnailAttachmentId === null
                ? {}
                : { thumbnailAttachmentId: row.thumbnailAttachmentId }),
            }
          : {
              missing: row.missing ?? row.href,
              reason: row.reason ?? "The page could not be read.",
            };
      const [current] = yield* read;
      if (current === undefined) return yield* new DecisionMocksNotFoundError(input);
      if (current.attachmentId !== null) return toMock(current);
      const [entry] = yield* sql<{ readonly threadId: ThreadId }>`
        SELECT thread_id AS "threadId" FROM agenda_assistant_shadow_entries
        WHERE entry_id = ${input.entryId}`;
      if (entry === undefined) return yield* new DecisionMocksNotFoundError(input);
      yield* sql`DELETE FROM agenda_decision_mocks
        WHERE entry_id = ${input.entryId} AND option_id = ${input.optionId}`;
      yield* ingest({
        entryId: input.entryId,
        threadId: entry.threadId,
        options: [{ id: input.optionId, label: input.optionId, href: current.href }],
      });
      const [after] = yield* read;
      return after === undefined ? toMock(current) : toMock(after);
    },
    Effect.catchTags({
      SqlError: (cause) => Effect.fail(storageError("retry the mock of a decision")(cause)),
    }),
  );

  return { ingest, retry };
});

export class DecisionMocks extends Context.Service<DecisionMocks, Effect.Success<typeof make>>()(
  "t3/agenda/DecisionMocks",
) {}

export const layer = Layer.effect(DecisionMocks, make);
