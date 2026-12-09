// Checks that Zen's model test catches each listed break of Zen's decisions: every mutation runs
// in its own copy of the Zen files with random seeds, and one the model passes is reported missed.
// Usage, from apps/web: node scripts/zen-mutations.ts [runs] [name prefix...]; ZEN_MUTATION_JOBS
// sets how many run at once.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

interface Mutation {
  readonly name: string;
  /** Run only the model's random tests whose name matches, and every recorded sequence; all when empty. */
  readonly rule: string;
  readonly file: "zenMachine.ts" | "zenOutbox.ts" | "zenDraftStore.ts";
  readonly edits: ReadonlyArray<readonly [old: string, neu: string]>;
}

const MUTATIONS: ReadonlyArray<Mutation> = [
  {
    name: "R10 what a tab had not sent does not come back after a reload",
    rule: "",
    file: "zenMachine.ts",
    edits: [["dock: { ...event.saved.dock, ...s.dock },", "dock: s.dock,"]],
  },
  {
    name: "R11 an item the server dropped leaves Zen with its refusal",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["  return [...items.values()];\n}", "  return [];\n}"]],
  },
  {
    name: "R12 moving on drops a refusal heard after the user acted",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["(shown === undefined || shown.includes(entry.id))", "shown !== null"]],
  },
  {
    name: "R13 notes follow whichever answer waits",
    rule: "",
    file: "zenOutbox.ts",
    edits: [
      [
        'if (after?.commandId !== op.afterCommand || after.settled?.outcome === "refused") {',
        "if (after === null) {",
      ],
    ],
  },
  {
    name: "R14 a landing read from the store hides a request a later look still lists",
    rule: "reachable",
    file: "zenMachine.ts",
    edits: [
      ['return listed ? ("unsure" as const) : ("landed" as const);', 'return "landed" as const;'],
    ],
  },
  {
    name: "R15 an older answer retried takes a later one's refusal away",
    rule: "delivered once",
    file: "zenOutbox.ts",
    edits: [
      [
        '!(older && (canTakeBackZenOutbox(current) || current.settled?.outcome === "refused"))',
        '!(canTakeBackZenOutbox(current) && older) && current.settled?.outcome !== "refused"',
      ],
    ],
  },
  {
    name: "R17 a Done another page sent leaves its card offering Done",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        '      (entry.kind === "read" || entry.kind === "snooze") &&\n      entry.settled?.outcome === "ok" &&',
        "      entry.kind === null &&",
      ],
    ],
  },
  {
    name: "R18 notes cut off after their answer go out again",
    rule: "pins",
    file: "zenMachine.ts",
    edits: [
      [
        "      if (command.pins.requestId !== null) {",
        "      if (command.pins.requestId === null) {",
      ],
    ],
  },
  {
    name: "R19 an answer picked online races one waiting in the outbox",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["  if (!online(ctx.s) || state.queued) {", "  if (!online(ctx.s)) {"]],
  },
  {
    name: "R20 a pin two entries gave back comes back twice",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [["[...back, ...kept]", "[...set.pins, ...kept]"]],
  },
  {
    name: "R21 a take-back or replacement the store has not run reads as answered elsewhere",
    rule: "elsewhere",
    file: "zenMachine.ts",
    edits: [["storeMaySend(s, zenOutboxAnswerId(thread.environmentId, requestId))", "false"]],
  },
  {
    name: "R22 a refusal heard for an entry another took the place of says nothing",
    rule: "elsewhere",
    file: "zenMachine.ts",
    edits: [["          refusedAfterLeaving(ctx, then);", "          void then;"]],
  },
  {
    name: "R23 a take-back the store refused leaves its item open",
    rule: "moves on to the item after",
    file: "zenMachine.ts",
    edits: [
      [
        "if (then.closed !== undefined && entry !== undefined",
        "if (then.closed === null && entry !== undefined",
      ],
    ],
  },
  {
    name: "R16 moving on skips an item that shows a refusal",
    rule: "moves on to the item after",
    file: "zenMachine.ts",
    edits: [
      ["return answeredItem(s, now) && !refused.has(item.key);", "return answeredItem(s, now);"],
    ],
  },
  {
    name: "R24 an entry handed on already ended does nothing where it is stored",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "    entry.settled !== undefined &&\n    entry.settled.handled !== true &&\n    replaced?.commandId !== entry.commandId",
        "    entry.settled !== undefined &&\n    entry.settled.handled !== true &&\n    replaced?.commandId === entry.commandId",
      ],
    ],
  },
  {
    name: "R25 an answer gone with its refusal remembered reads as maybe landed",
    rule: "answered elsewhere",
    file: "zenMachine.ts",
    edits: [
      [
        'state === "waiting" || refused ? null : "unsure",',
        'state === "waiting" ? null : "unsure",',
      ],
    ],
  },
  {
    name: "R26 a take-back handed on ends without the store",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "        then.adopted !== true &&\n        onlyHere(outbox, then.id) &&\n        !takesHanded(op) &&\n        outbox.adopted[then.id] === undefined\n",
        "        true\n",
      ],
    ],
  },
  {
    name: "R27 an answer given beside other sections never moves on",
    rule: "Zen moves on",
    file: "zenMachine.ts",
    edits: [["    liveSections(ctx.s).length === 0 &&", "    liveSections(ctx.s).length < 0 &&"]],
  },
  {
    name: "R28 a queueing the store refused is stored by a late copy",
    rule: "delivered once",
    file: "zenOutbox.ts",
    edits: [
      [
        "          gone[op.entry.commandId] = iso(now);\n          // Handed on untried",
        "          // Handed on untried",
      ],
    ],
  },
  {
    name: "R29 an entry that ended here while the store refused it is dealt with again",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [["    if (endedHere) return;\n", ""]],
  },
  {
    name: "R30 a closed page's orphaned notes come back as this window's pins",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "if (entry.queuedBy === undefined || entry.queuedBy === ctx.s.windowId)",
        "if (entry.queuedBy !== null)",
      ],
    ],
  },
  {
    name: "R31 a landing after an undo moves the user on",
    rule: "Zen moves on",
    file: "zenMachine.ts",
    edits: [["patch(ctx, { undo: null, moves: s.moves + 1 });", "patch(ctx, { undo: null });"]],
  },
  {
    name: "R32 a late landing moves a view that left the item and came back",
    rule: "Zen moves on",
    file: "zenMachine.ts",
    edits: [
      [
        "if (s.moves !== from.moves || s.visits !== from.visits) return;",
        "if (s.moves !== from.moves) return;",
      ],
    ],
  },
  {
    name: "M2 a refused offline answer keeps its text from the message box",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["const kept = keepText(ctx, [entry, ...notes]);", "const kept = false;"]],
  },
  {
    name: "M3 a late landing moves a user who went on",
    rule: "moves on to the item after",
    file: "zenMachine.ts",
    edits: [
      [
        "if (s.moves !== from.moves || s.visits !== from.visits) return;",
        "if (s.visits !== from.visits) return;",
      ],
    ],
  },
  {
    name: "M4 a refusal leaves no word on its card",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        'const drop = own && (outcome === "ok" || !zenOutboxShowsRefusal(entry));',
        "const drop = own;",
      ],
    ],
  },
  {
    name: "M5 a delayed Done marks its reply read ten days late",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        'readAt: item.kind === "reply" ? iso(ctx.io.now) : null,',
        'readAt: item.kind === "reply" ? iso(ctx.io.now + 864_000_000) : null,',
      ],
    ],
  },
  {
    name: "M6 a number key ignores the section the user is in",
    rule: "keys answer",
    file: "zenMachine.ts",
    edits: [
      [
        'const active = zenActiveSection(s.card.sections, s.chosen[zenThreadKey(thread)] ?? null);\n  if (active?.kind !== "question"',
        'const active = zenActiveSection(s.card.sections, null);\n  if (active?.kind !== "question"',
      ],
    ],
  },
  {
    name: "M7 a Done while another waits queues a second",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        "if (item === null || s.closing[item.key] !== undefined) return;\n      const actions",
        "if (item === null) return;\n      const actions",
      ],
      [
        "      if (zenLeavePending(s, item.key, ctx.io.now) !== null) return;\n      const pins = takePins(ctx, item.key);",
        "      const pins = takePins(ctx, item.key);",
      ],
    ],
  },
  {
    name: "M8 a closing that did not land keeps its item closed",
    rule: "reachable",
    file: "zenMachine.ts",
    edits: [
      [
        "function dropClosingOf(ctx: Ctx, commandId: string) {\n  if (",
        "function dropClosingOf(ctx: Ctx, commandId: string) {\n  if (commandId.length > 0) return;\n  if (",
      ],
    ],
  },
  {
    name: "M9 a Done, Keep or Remind whose outcome nobody knows is dropped",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        '    writeOutbox(ctx, [\n      {\n        op: "release",',
        '    if (isLeave(entry)) {\n      writeOutbox(ctx, [{ op: "drop", id, commandId: entry.commandId, notes: false }]);\n      return;\n    }\n    writeOutbox(ctx, [\n      {\n        op: "release",',
      ],
    ],
  },
  {
    name: "M10 a refused answer keeps showing as answered here",
    rule: "answered elsewhere",
    file: "zenMachine.ts",
    edits: [
      ["          !landed\n            ? null\n", '          !landed\n            ? "sending"\n'],
    ],
  },
  {
    name: "R1 a refusal another window's send heard leaves the notes nowhere",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        '      if (outcome === "refused" && entry.kind === "read" && entry.notes !== undefined && !notesSent)',
        '      if (outcome === "refused" && entry.kind === "read" && entry.notes !== undefined && notesSent)',
      ],
    ],
  },
  {
    name: "R2 a send nobody knows the end of goes again with no wait",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        "const at = ctx.io.now + threadOutboxRetryDelayMs(attempts);",
        "const at = ctx.io.now + 0 * threadOutboxRetryDelayMs(attempts);",
      ],
    ],
  },
  {
    name: "R3 an older copy's change removes a newer entry",
    rule: "",
    file: "zenOutbox.ts",
    edits: [
      [
        '      case "drop":\n        results.push(\n          same',
        '      case "drop":\n        results.push(\n          current !== undefined',
      ],
    ],
  },
  {
    name: "R6 a step outlives the claim it went under",
    rule: "",
    file: "zenOutbox.ts",
    edits: [
      [
        "const CLAIM_MS = ZEN_STEP_BOUND_MS + 30_000;",
        "const CLAIM_MS = ZEN_STEP_BOUND_MS - 30_000;",
      ],
    ],
  },
  {
    name: "R8 a closing page hands on nothing it had not stored",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        "  const rawUnstored = state.outbox.writes.flatMap((write) =>",
        "  const rawUnstored = state.outbox.writes.slice(0, 0).flatMap((write) =>",
      ],
    ],
  },
  {
    name: "R9 a second hand-off sends again what went out",
    rule: "",
    file: "zenOutbox.ts",
    edits: [
      [
        "        if (gone[op.entry.commandId] !== undefined) {",
        "        if (gone[op.entry.commandId] === null) {",
      ],
    ],
  },
  {
    name: "R7 an undo that failed says nothing",
    rule: "",
    file: "zenMachine.ts",
    edits: [
      [
        '      if (outcome === "refused")\n        ctx.effects.push({\n          type: "toast",\n          toast: { kind: "undo-failed"',
        '      if (outcome === "refused" && outcome.length < 0)\n        ctx.effects.push({\n          type: "toast",\n          toast: { kind: "undo-failed"',
      ],
    ],
  },
  {
    name: "R33 a direct reply cut off returns its text and pins to be sent anew",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        '    case "reply": {\n      const clearDock = (ctx.s.dock[command.dockKey] ?? "").trim() === command.text;\n      if (movedToOutbox) {',
        '    case "reply": {\n      const clearDock = (ctx.s.dock[command.dockKey] ?? "").trim() === command.text;\n      if (movedToOutbox && false) {',
      ],
    ],
  },
  {
    name: "R34 a closing page does not hand on an in-flight reply or notes",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "  const out = Object.values(state.commands).flatMap((command): ReadonlyArray<ZenOutboxOp> => {",
        "  const out = Object.values(state.commands).slice(0, 0).flatMap((command): ReadonlyArray<ZenOutboxOp> => {",
      ],
    ],
  },
  {
    name: "R35 a client 60 s timeout reads as a refusal instead of unknown",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        '  if (tag === "EnvironmentRpcUnavailableError") return "unknown";',
        '  if (tag === "EnvironmentRpcUnavailableError") return "refused";',
      ],
    ],
  },
  {
    name: "R36 a broken store that never loaded stops every outbox send",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      ["  if (!outbox.loaded && !outbox.storeFailed) return;", "  if (!outbox.loaded) return;"],
    ],
  },
  {
    name: "R37 a failed initial store read gives no toast",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        '      if (!outbox.storeFailed) ctx.effects.push({ type: "toast", toast: { kind: "store-failed" } });\n      ctx.effects.push({ type: "wake", at: retryAt });\n      return;',
        '      ctx.effects.push({ type: "wake", at: retryAt });\n      return;',
      ],
    ],
  },
  {
    name: "R38 a retry after a late store commit does not replay its receipt",
    rule: "",
    file: "zenOutbox.ts",
    edits: [
      ["      if (receipts[op.opId] !== undefined) {", "      if (receipts[op.opId] === null) {"],
    ],
  },
  {
    name: "R39 a timed-out queueing sends locally while another window may also send it",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        '        (!write.failed || write.hadUncertain === true) &&\n        write.ops.some((op) => op.op === "queue" && op.entry.id === id),',
        '        !write.failed &&\n        write.ops.some((op) => op.op === "queue" && op.entry.id === id),',
      ],
      ["      write.failed &&\n      write.hadUncertain !== true &&", "      write.failed &&"],
    ],
  },
  {
    name: "R40 a duplicated live tab restores the source tab's drafts",
    rule: "pins reach the agent",
    file: "zenDraftStore.ts",
    edits: [
      ["  if (tabId !== null && otherTabAlive)", "  if (tabId !== null && otherTabAlive && false)"],
    ],
  },
  {
    name: "R41 a timed-out approval decline with inline pins loses its pins",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "        else if (command.pins !== null) {",
        "        else if (command.pins === null && false) {",
      ],
    ],
  },
  {
    name: "R42 an adopted settle on a stale or unloaded broken store drops its follow-up",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "  return outbox.writes.some(\n    (write) =>\n      write.failed &&",
        "  if (outbox.loaded || outbox.storeFailed) return true;\n  return outbox.writes.some(\n    (write) =>\n      write.failed &&",
      ],
    ],
  },
  {
    name: "R43 an offline pick behind an unstored landing hides the request's elsewhere outcome",
    rule: "answered elsewhere",
    file: "zenMachine.ts",
    edits: [
      [
        "  if (s.outbox.entries[id]?.settled !== undefined) return false;",
        "  if (s.outbox.entries[id]?.settled === null) return false;",
      ],
    ],
  },
  {
    name: "R44 a direct reply moved to the outbox never advances when it lands",
    rule: "Zen moves on",
    file: "zenMachine.ts",
    edits: [
      [
        "          ...(command.advance === null\n            ? {}",
        "          ...(command.advance === null || true\n            ? {}",
      ],
    ],
  },
  {
    name: "R45 a failed queueing jumps behind an in-flight take-back on retryStore",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        "  if (outbox.writes.some((write) => !write.failed)) return;",
        "  if (outbox.writes.some((write) => !write.failed && false)) return;",
      ],
      [
        "    writes: [merged, ...outbox.writes.filter((write) => !write.failed)],",
        "    writes: [...outbox.writes.filter((write) => !write.failed), merged],",
      ],
    ],
  },
  {
    name: "R46 handing off an ok-settled entry from a failing store re-sends it",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        "        settledOk.has(op.entry.commandId) ||",
        "        (settledOk.has(op.entry.commandId) && false) ||",
      ],
    ],
  },
  {
    name: "R47 handing off a locally settled refusal duplicates composer text and toast",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      ["    entry.settled.handled !== true &&", "    (entry.settled.handled !== true || true) &&"],
    ],
  },
  {
    name: "R48 two-hop hand-off drops intermediate opId receipt",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "return { ...rest, claimReceipts: [...(op.claimReceipts ?? []), opId] };",
        "return { ...rest, claimReceipts: [op.claimReceipts?.[0] ?? opId] };",
      ],
    ],
  },
  {
    name: "R49 zenDrafts keeps untrimmed dock text of an in-flight reply",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        '  for (const command of Object.values(state.commands)) {\n    if (command.kind === "reply" && (dock[command.dockKey] ?? "").trim() === command.text)',
        '  for (const command of Object.values(state.commands)) {\n    if (command.kind === "reply" && dock[command.dockKey] === command.text)',
      ],
    ],
  },
  {
    name: "R50 refused pins-only message stays in IndexedDB instead of being dropped",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        'const drop = own && (outcome === "ok" || !zenOutboxShowsRefusal(entry));',
        'const drop = own && (outcome === "ok" || entry.kind === "reopen");',
      ],
    ],
  },
  {
    name: "R51 direct reply moving to outbox on unknown outcome still fires send-failed toast",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        'if (result?.kind === "failure" && !result.interrupted && !movedToOutbox)',
        'if (result?.kind === "failure" && !result.interrupted)',
      ],
    ],
  },
  {
    name: "R52 closing page drops unstored ok settle for an already-stored entry",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["        return onlyLocal || sameAtomicQueue ? [] : [op];", "        return [];"]],
  },
  {
    name: "R53 refused pins-only message dropped on settle omits refused gone tombstone",
    rule: "Zen moves on",
    file: "zenOutbox.ts",
    edits: [
      [
        '          const removed = remove([op.id, ...notes]);\n          if (op.outcome === "refused") gone',
        '          const removed = remove([op.id, ...notes]);\n          if (op.outcome === "refused" && false) gone',
      ],
    ],
  },
  {
    name: "R54 adopted take-back runs locally on a full store instead of waiting",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "        then.adopted !== true &&\n        onlyHere(outbox, then.id) &&\n        !takesHanded",
        "        onlyHere(outbox, then.id) &&\n        !takesHanded",
      ],
    ],
  },
  {
    name: "R55 orphaned notes whose answer was already settled refused locally return pins twice on retryStore",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "                  then.entry.after === op.id &&",
        "                  then.entry.after === op.id && false &&",
      ],
    ],
  },
  {
    name: "R56 locally replaced answer whose replacement was taken back is still handed off on close",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        "        ((replacedHere.has(op.entry.commandId) || endedHere.has(op.entry.commandId)) &&",
        "        (false &&",
      ],
    ],
  },
  {
    name: "R57 split-write in-flight queue plus settle(ok) drops settle(ok) on zenHandOff",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        "        const onlyLocal = unstoredQueued.has(op.commandId) && !maybeStoredQueued.has(op.commandId);",
        "        const onlyLocal = unstoredQueued.has(op.commandId);",
      ],
    ],
  },
  {
    name: "R58 split-write in-flight queue plus pending settle(refused) hands off settled entry",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        "          pendingRefused.has(op.entry.commandId) &&",
        "          pendingRefused.has(op.entry.commandId) && false &&",
      ],
    ],
  },
  {
    name: "R59 follow-up notes keep afterCommand when their answer settled ok before hand-off",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      ["        if (settledOk.has(target)) {", "        if (settledOk.has(target) && false) {"],
    ],
  },
  {
    name: "R60 follow-up notes stay pointed at replaced answer instead of retargeting to replacement",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "        if (target !== baseOp.afterCommand) return [{ ...baseOp, afterCommand: target }];",
        "        if (target !== baseOp.afterCommand && false) return [{ ...baseOp, afterCommand: target }];",
      ],
    ],
  },
  {
    name: "R61 readOwnAnswers ignores refused gone tombstone for offline reply closing flags",
    rule: "Zen moves on",
    file: "zenMachine.ts",
    edits: [
      [
        "        if (ctx.s.outbox.gone[`refused:${commandId}`] !== undefined) dropClosingOf(ctx, commandId);",
        "        if (ctx.s.outbox.gone[`refused:${commandId}`] !== undefined && false) dropClosingOf(ctx, commandId);",
      ],
    ],
  },
  {
    name: "R62 earlier refused answer on same request suppresses pin recovery for newer orphaned notes",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        '                  ((queueOp?.op === "queue" && queueOp.afterCommand === op.commandId) ||',
        '                  (true || (queueOp?.op === "queue" && queueOp.afterCommand === op.commandId) ||',
      ],
    ],
  },
  {
    name: "R63 adopted settle(refused) runs locally on a failing store instead of waiting",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        '    if (then.kind === "settled") return then.adopted !== true && onlyHere(outbox, then.entry.id);',
        '    if (then.kind === "settled") return onlyHere(outbox, then.entry.id);',
      ],
    ],
  },
  {
    name: "R64 applyZenOutboxOps picks oldest claimReceipts entry instead of newest on out-of-order late commits",
    rule: "pins reach the agent",
    file: "zenOutbox.ts",
    edits: [
      [
        "          ? op.claimReceipts?.findLast((id) => receipts[id] !== undefined)",
        "          ? op.claimReceipts?.find((id) => receipts[id] !== undefined)",
      ],
    ],
  },
  {
    name: "R65 zenHandOff ignores op drop and resurrects dismissed direct refusal on a failing store",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        "        droppedHere.has(op.entry.commandId) ||",
        "        (droppedHere.has(op.entry.commandId) && false) ||",
      ],
    ],
  },
  {
    name: "R66 retryStore keeps afterCommand on notes whose answer already settled ok locally",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "        settledOk.has(finalCommand(op.afterCommand))",
        "        settledOk.has(finalCommand(op.afterCommand)) && false",
      ],
    ],
  },
  {
    name: "R67 storeMaySend ignores answers queued in in-flight or timed-out writes after take-back",
    rule: "answered elsewhere",
    file: "zenMachine.ts",
    edits: [
      [
        "  return s.outbox.writes.some(\n    (write) =>\n      (!write.failed || write.hadUncertain === true) &&",
        "  return s.outbox.writes.some(\n    (write) =>\n      false && (!write.failed || write.hadUncertain === true) &&",
      ],
    ],
  },
  {
    name: "R68 settling one window's refused answer drops another window's follow-up notes for the same request",
    rule: "pins reach the agent",
    file: "zenOutbox.ts",
    edits: [
      [
        "          canTakeBackZenOutbox(note) &&\n          (parent.queuedBy === undefined ||\n            note.queuedBy === undefined ||\n            note.queuedBy === parent.queuedBy),",
        "          true,",
      ],
    ],
  },
  {
    name: "R69 orphaned notes whose answer was already taken back locally return pins twice on retryStore",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        '                other.op === "take-back" &&',
        '                other.op === "take-back" && false &&',
      ],
    ],
  },
  {
    name: "R70 a page back from the back-forward cache finishes what another page took from it",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        '    case "handed-off":\n      handedOff(ctx);\n      return;',
        '    case "handed-off":\n      return;',
      ],
    ],
  },
  {
    name: "R72 a page back from the back-forward cache retries the failed changes it handed on",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        '(op.op === "claim" || op.op === "release") && !gaveAway(op.id) ? [index] : [],',
        "[index],",
      ],
    ],
  },
  {
    name: "R73 a page back from the back-forward cache goes on sending an entry another page took",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        "sending: Object.fromEntries(Object.entries(outbox.sending).filter(([id]) => !gaveAway(id))),",
        "sending: outbox.sending,",
      ],
    ],
  },
  {
    name: "R74 a page back from the back-forward cache settles replies another page took",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        "Object.entries(s.commands).filter(([, command]) => !handed.includes(command)),",
        "Object.entries(s.commands),",
      ],
    ],
  },
  {
    name: "R75 a page back from the back-forward cache forgets what another page took from it",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        "    ...outbox.handedOn,\n    ...outbox.writes.flatMap",
        "    ...outbox.handedOn.filter(() => false),\n    ...[].flatMap",
      ],
    ],
  },
  {
    name: "R76 a closing page does not hand on dropping a stored refusal",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        'if (op.op === "drop") return droppedHere.has(op.commandId) ? [] : [op];',
        'if (op.op === "drop") return [];',
      ],
    ],
  },
  {
    name: "R77 a page taking a hand-off ignores the drops in it",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [['            op.op === "drop" ||\n', ""]],
  },
  {
    name: "R78 a queueing does not say what it replaced here",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["? { ...op, ends: removed.map((gone) => gone.commandId) }", "? op"]],
  },
  {
    name: "R79 the store brings back an answer replaced where it never held it",
    rule: "delivered once",
    file: "zenOutbox.ts",
    edits: [["for (const ended of op.ends ?? [])", "for (const ended of [] as string[])"]],
  },
  {
    name: "R80 the store brings back an entry taken back before it held it",
    rule: "delivered once",
    file: "zenOutbox.ts",
    edits: [["        if (!same && gone[op.commandId] === undefined) {", "        if (false) {"]],
  },
  {
    name: "R81 an entry taken from a hand-off goes out without the store",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["    s.outbox.adopted[entry.id] !== entry.commandId &&\n", ""]],
  },
  {
    name: "R82 an entry waits unsent for ever",
    rule: "Zen Round 11 invariants",
    file: "zenMachine.ts",
    edits: [["      expire(ctx, entry);\n", "      void entry;\n"]],
  },
  {
    name: "R83 the store expires an entry another window started",
    rule: "Zen Round 11 invariants",
    file: "zenOutbox.ts",
    edits: [
      ["          (op.expired === true && !canTakeBackZenOutbox(current))", "          false"],
    ],
  },
  {
    name: "R84 a handed on take-back forgets what it removed",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [["        return [held.length > 0 ? { ...op, held } : op];", "        return [op];"]],
  },
  {
    name: "R85 a queueing the store turned down reads as maybe landed",
    rule: "answered elsewhere",
    file: "zenOutbox.ts",
    edits: [
      ["            gone[`refused:${op.entry.commandId}`] = iso(now);\n", "            void 0;\n"],
    ],
  },
  {
    name: "R86 a handed on end of an entry the store never held does nothing",
    rule: "delivered once",
    file: "zenOutbox.ts",
    edits: [
      [
        "        if (current === undefined && op.entry !== undefined && gone[op.commandId] === undefined) {",
        "        if (false) {",
      ],
    ],
  },
  {
    name: "R87 any queueing the store turned down reads as not counted",
    rule: "answered elsewhere",
    file: "zenOutbox.ts",
    edits: [
      [
        "          if (op.claimReceipts !== undefined && op.entry.attemptedAt === undefined)\n",
        "          if (true)\n",
      ],
    ],
  },
  {
    name: "R88 a closing page hands on a copy it replaced after taking it back from another page",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["        for (const ended of op.ends ?? []) endedHere.add(ended);\n", ""]],
  },
  {
    name: "R89 a reply handed on from the back-forward cache no longer moves the user on",
    rule: "Zen moves on",
    file: "zenMachine.ts",
    edits: [
      [
        "    if (command.advance !== null)\n      leaving[commandId] = {",
        "    if (false)\n      leaving[commandId] = {",
      ],
    ],
  },
  {
    name: "R90 a handed on reply lets its closing flag go when the item changes",
    rule: "Zen moves on",
    file: "zenMachine.ts",
    edits: [["flag.handed?.[commandId] === true && waiting.has(commandId)", "false"]],
  },
  {
    name: "R91 another window's notes follow this window's replacement answer",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "        if (target !== baseOp.afterCommand && queuedByOf.get(target) !== baseOp.entry.queuedBy)\n          return [baseOp];\n",
        "",
      ],
    ],
  },
  {
    name: "R92 a refused replacement of a stored entry stays out of what a page hands on",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["!(gaveAway(op.entry.id) || given)", "!gaveAway(op.entry.id)"]],
  },
  {
    name: "R93 a send still out leaves the view of the page that handed it on",
    rule: "Zen moves on",
    file: "zenMachine.ts",
    edits: [
      [
        '      return entry === null ? [] : [{ op: "queue", entry: { ...entry, attempts: 1 } }];\n    }),\n  ];',
        "      return entry === null ? [] : [];\n    }),\n  ];",
      ],
    ],
  },
  {
    name: "R94 a claim made before an end handed on still sends",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        "    (entry.commandId === commandId && entry.settled !== undefined) ||\n    (stored?.commandId !== commandId && ctx.s.outbox.gone[commandId] !== undefined)",
        "    false",
      ],
    ],
  },
  {
    name: "R95 a refusal here moves notes another page took too",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "            ctx.s.outbox.handedOn.some((op) => op.entry.commandId === gone.commandId)",
        "            false",
      ],
    ],
  },
  {
    name: "R96 pins queue after an answer this page handed on",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["      !handedAway &&\n", ""]],
  },
  {
    name: "R97 a hand-off taken back stays handed on",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [["            !taken.has(op.entry.commandId) ||", "            true ||"]],
  },
  {
    name: "R98 a take-back of notes handed on ends here while the store refuses it",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["        !takesHanded(op) &&\n        outbox.adopted", "        outbox.adopted"]],
  },
  {
    name: "R99 a closing page leaves out another window's notes its replacement dropped",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [['          (op.entry.kind !== "message" ||\n', "          (true ||\n"]],
  },
  {
    name: "R100 an answer replaced untried reads as maybe landed",
    rule: "answered elsewhere",
    file: "zenOutbox.ts",
    edits: [["          gone[`refused:${current.commandId}`] ??= iso(now);", "          void 0;"]],
  },
  {
    name: "R101 a take-back where the store holds another answer leaves a late copy free",
    rule: "delivered once",
    file: "zenOutbox.ts",
    edits: [
      [
        "        if (!same && gone[op.commandId] === undefined) {",
        "        if (current === undefined && gone[op.commandId] === undefined) {",
      ],
    ],
  },
  {
    name: "R102 a closing page hands on no end for an answer it replaced",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [["  return [...ended, ...unstored, ...out];", "  return [...unstored, ...out];"]],
  },
  {
    name: "R103 a take-back of an entry taken from a hand-off ends here while the store refuses it",
    rule: "pins reach the agent",
    file: "zenMachine.ts",
    edits: [
      [
        "        !takesHanded(op) &&\n        outbox.adopted[then.id] === undefined\n",
        "        !takesHanded(op)\n",
      ],
    ],
  },
  {
    name: "R104 a take-back the store never held leaves the notes it took back free",
    rule: "pins reach the agent",
    file: "zenOutbox.ts",
    edits: [
      ["          for (const held of op.held ?? []) gone[held.commandId] ??= iso(now);\n", ""],
    ],
  },
  {
    name: "R105 a claim answered after its entry was ended and dropped still sends",
    rule: "delivered once",
    file: "zenMachine.ts",
    edits: [
      [
        "    (stored?.commandId !== commandId && ctx.s.outbox.gone[commandId] !== undefined)",
        "    false",
      ],
    ],
  },
];

const web = NodePath.join(import.meta.dirname, "..");
const zen = NodePath.join(web, "src/components/zen");
const [runs = "1000", ...only] = process.argv.slice(2);
const chosen = MUTATIONS.filter(
  (mutation) => only.length === 0 || only.some((prefix) => mutation.name.startsWith(prefix)),
);

type Result = { outcome: "caught" | "MISSED" | "ERROR"; detail: string };

/** Runs one mutation in its own copy and says whether the model failed on it. */
function check(mutation: Mutation, index: number): Promise<Result> {
  const dir = NodePath.join(web, `src/components/zen-mutant-${index}`);
  NodeFS.rmSync(dir, { recursive: true, force: true });
  NodeFS.mkdirSync(dir);
  for (const name of [
    "zenMachine.ts",
    "zenOutbox.ts",
    "zenDraftStore.ts",
    "zen.logic.ts",
    "zen.model.test.ts",
  ])
    NodeFS.cpSync(NodePath.join(zen, name), NodePath.join(dir, name));
  const path = NodePath.join(dir, mutation.file);
  let source = NodeFS.readFileSync(path, "utf8");
  for (const [old, neu] of mutation.edits) {
    if (source.split(old).length !== 2) {
      NodeFS.rmSync(dir, { recursive: true, force: true });
      return Promise.resolve({ outcome: "ERROR", detail: "its pattern is not in the code once" });
    }
    source = source.replace(old, neu);
  }
  NodeFS.writeFileSync(path, source);
  // Thousands of sequences per rule take longer than the default test timeout.
  const args = [
    "test",
    "run",
    "--testTimeout=3000000",
    `src/components/zen-mutant-${index}/zen.model.test.ts`,
  ];
  if (mutation.rule !== "")
    args.push("-t", `${mutation.rule}|Zen model regressions|Zen Round \\d+ invariants`);
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      NodePath.join(web, "../../node_modules/.bin/vp"),
      args,
      {
        cwd: web,
        env: { ...process.env, ZEN_MODEL_SEED: "random", ZEN_MODEL_RUNS: runs },
        maxBuffer: 64 * 1024 * 1024,
        timeout: 3_600_000,
      },
      (error, stdout, stderr) => {
        NodeFS.rmSync(dir, { recursive: true, force: true });
        const lines = `${stdout}${stderr}`.replaceAll(/\u001b\[[0-9;]*m/g, "").split("\n");
        const violation = lines
          .find((line) => line.includes("✗") || line.trim().startsWith("AssertionError:"))
          ?.trim();
        const failed = lines.find((line) => /^\w*Error\b/.test(line.trim()))?.trim();
        resolve(
          error === null
            ? { outcome: "MISSED", detail: "" }
            : violation !== undefined
              ? { outcome: "caught", detail: violation.slice(0, 300) }
              : lines.some((line) => line.includes("keeps changing the store"))
                ? { outcome: "caught", detail: "a window never settles" }
                : { outcome: "ERROR", detail: (failed ?? error.message).slice(0, 300) },
        );
      },
    );
  });
}

const results = new Map<string, Result>();
let next = 0;
const workers = Array.from(
  {
    // A batch slot may report one core; ZEN_MUTATION_JOBS sets how many copies run at once.
    length: Math.max(
      1,
      Math.min(
        chosen.length,
        Number(process.env.ZEN_MUTATION_JOBS ?? Math.floor(NodeOS.availableParallelism() / 2)),
      ),
    ),
  },
  async () => {
    while (next < chosen.length) {
      const index = next++;
      results.set(chosen[index]!.name, await check(chosen[index]!, index));
    }
  },
);
await Promise.all(workers);
let missed = 0;
for (const mutation of chosen) {
  const result = results.get(mutation.name)!;
  if (result.outcome !== "caught") missed += 1;
  console.log(`${result.outcome.padEnd(6)}  ${mutation.name}`);
  if (result.detail !== "") console.log(`        ${result.detail}`);
}
process.exitCode = missed === 0 ? 0 : 1;
