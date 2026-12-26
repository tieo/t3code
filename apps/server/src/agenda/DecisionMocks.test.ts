import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewBrowser from "../preview/PreviewBrowser.ts";
import * as DecisionMocks from "./DecisionMocks.ts";
import * as Notices from "./Notices.ts";
import * as Requests from "./Requests.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

// No browser is installed, so a mock is stored without its thumbnail.
const noBrowser = Layer.succeed(
  PreviewBrowser.PreviewBrowser,
  PreviewBrowser.PreviewBrowser.of({
    executable: Effect.fail(
      new PreviewBrowser.PreviewBrowserInstallError({
        detail: "This test has no preview browser.",
      }),
    ),
    installed: Effect.succeedNone,
  }),
);

const layer = DecisionMocks.layer.pipe(
  Layer.provideMerge(Notices.layer),
  Layer.provideMerge(Requests.layer),
  Layer.provideMerge(noBrowser),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-decision-mocks-" })),
  Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
  Layer.provideMerge(NodeServices.layer),
);

// The Resource Tree decision as the session wrote it, links pointing into a temp folder.
const ENTRY_TEXT = (links: ReadonlyArray<string>) =>
  [
    "Choose the resource tree layout. I recommend Reconciliation (85%) because it exposes overlapping counters and missing coverage on the same screen.",
    `[Reconciliation](${links[0]})`,
    `[Device comparison](${links[1]})`,
    `[Measured changes](${links[2]})`,
  ].join("\n");
const LABELS = ["Reconciliation", "Device comparison", "Measured changes"] as const;
const OPTION_IDS = ["msg-tree:152", "msg-tree:207", "msg-tree:262"] as const;

const page = (name: string) => `<!doctype html><title>${name}</title><p>${name}</p>`;

let entries = 0;
const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const infos = yield* Notices.Notices;
  const mocks = yield* DecisionMocks.DecisionMocks;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-mocks-" });
  const files = LABELS.map((label) =>
    path.join(directory, `${label.toLowerCase().replace(/ /g, "-")}.html`),
  );
  for (const [index, file] of files.entries()) {
    yield* fileSystem.writeFileString(file, page(LABELS[index]!));
  }
  const threadId = ThreadId.make("import:codex:4d9fd97e-f38d-5692-9399-bea3398d3de3");
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* sql`INSERT OR IGNORE INTO orchestration_v2_projection_threads
    (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
    VALUES (${threadId},'project','Codeguard','codex','full-access','default',${at},${at},'{}')`;
  // The decide entry of the assistant's store, under the id its Agenda row has.
  const messageId = `msg-tree-${(entries += 1)}`;
  const itemId = `shadow:${messageId}:0`;
  const rowId = `shadow:${messageId}`;
  yield* sql`INSERT INTO agenda_assistant_shadow_entries (entry_id,kind,thread_id,message_id,start_offset,end_offset,
      quote,options_json,decision_state,created_at)
    VALUES (${itemId},'decide',${threadId},${messageId},0,10,${ENTRY_TEXT(files)},
      ${JSON.stringify(
        LABELS.map((label, index) => ({
          id: OPTION_IDS[index],
          start: index,
          end: index + 1,
          label,
        })),
      )},'open',${at})`;
  const options = (hrefs: ReadonlyArray<string | undefined>) =>
    LABELS.map((label, index) => ({
      id: OPTION_IDS[index]!,
      label,
      ...(hrefs[index] === undefined ? {} : { href: hrefs[index] }),
    }));
  const row = Effect.gen(function* () {
    const first = yield* infos.subscribeAgenda().pipe(Stream.runHead);
    return Option.getOrThrow(first).items.find((item) => item.id === rowId);
  });
  return { itemId, threadId, files, directory, options, row, mocks, fileSystem, path };
});

it.layer(layer)("DecisionMocks", (it) => {
  it.effect("stores each option's local page, keyed by option id", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      yield* s.mocks.ingest({
        entryId: s.itemId,
        threadId: s.threadId,
        options: s.options(s.files),
      });
      const stored = (yield* s.row)?.decisionMocks ?? {};
      assert.deepStrictEqual(Object.keys(stored), [...OPTION_IDS]);
      for (const [index, id] of OPTION_IDS.entries()) {
        const mock = stored[id];
        if (mock === undefined || !("attachmentId" in mock)) return assert.fail("not stored");
        assert.strictEqual(mock.title, LABELS[index]);
        const file = s.path.join(yield* ServerConfigDir, `${mock.attachmentId}.html`);
        assert.strictEqual(mock.bytes, Buffer.byteLength(yield* s.fileSystem.readFileString(file)));
      }
    }),
  );

  it.effect("records an unreadable path and a web address as missing with the reason", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      const gone = `${s.directory}/gone.html`;
      yield* s.mocks.ingest({
        entryId: s.itemId,
        threadId: s.threadId,
        options: s.options([s.files[0], gone, "https://example.org/mock.html"]),
      });
      const stored = (yield* s.row)?.decisionMocks ?? {};
      assert.isTrue("attachmentId" in stored[OPTION_IDS[0]]!);
      const unreadable = stored[OPTION_IDS[1]];
      if (unreadable === undefined || !("missing" in unreadable)) return assert.fail("not missing");
      assert.strictEqual(unreadable.missing, gone);
      assert.isTrue(unreadable.reason.length > 0);
      const url = stored[OPTION_IDS[2]];
      if (url === undefined || !("missing" in url)) return assert.fail("url not missing");
      assert.strictEqual(url.missing, "https://example.org/mock.html");
    }),
  );

  it.effect(
    "changes nothing when the same entry is derived again, and redoes only a changed href",
    () =>
      Effect.gen(function* () {
        const s = yield* setup;
        const call = (hrefs: ReadonlyArray<string | undefined>) =>
          s.mocks.ingest({ entryId: s.itemId, threadId: s.threadId, options: s.options(hrefs) });
        yield* call(s.files);
        const before = (yield* s.row)?.decisionMocks;
        assert.deepStrictEqual(yield* call(s.files), { ingested: 0 });
        assert.deepStrictEqual((yield* s.row)?.decisionMocks, before);
        const other = s.path.join(s.directory, "changed.html");
        yield* s.fileSystem.writeFileString(other, page("changed"));
        assert.deepStrictEqual(yield* call([s.files[0], other, s.files[2]]), { ingested: 1 });
        const after = (yield* s.row)?.decisionMocks ?? {};
        assert.deepStrictEqual(after[OPTION_IDS[0]], before?.[OPTION_IDS[0]]);
        assert.deepStrictEqual(after[OPTION_IDS[2]], before?.[OPTION_IDS[2]]);
        assert.notDeepEqual(after[OPTION_IDS[1]], before?.[OPTION_IDS[1]]);
      }),
  );
  it.effect("retries a missing mock once its page exists, and leaves a stored one alone", () =>
    Effect.gen(function* () {
      const s = yield* setup;
      const later = s.path.join(s.directory, "later.html");
      yield* s.mocks.ingest({
        entryId: s.itemId,
        threadId: s.threadId,
        options: s.options([s.files[0], later, undefined]),
      });
      const [stored, absent] = [OPTION_IDS[0], OPTION_IDS[1]];
      const before = (yield* s.row)?.decisionMocks ?? {};
      assert.property(before[absent]!, "missing");
      const stillMissing = yield* s.mocks.retry({ entryId: s.itemId, optionId: absent });
      assert.property(stillMissing, "missing");
      yield* s.fileSystem.writeFileString(later, page("later"));
      const retried = yield* s.mocks.retry({ entryId: s.itemId, optionId: absent });
      assert.property(retried, "attachmentId");
      assert.deepStrictEqual((yield* s.row)?.decisionMocks?.[absent], retried);
      const kept = yield* s.mocks.retry({ entryId: s.itemId, optionId: stored });
      assert.deepStrictEqual(kept, before[stored]);
      const unknown = yield* Effect.flip(
        s.mocks.retry({ entryId: s.itemId, optionId: "msg-tree:999" }),
      );
      assert.strictEqual(unknown._tag, "DecisionMocksNotFoundError");
    }),
  );
});

const ServerConfigDir = ServerConfig.ServerConfig.pipe(
  Effect.map((config) => config.attachmentsDir),
);
