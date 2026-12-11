import {
  InfoItemId,
  InfoItemsHistoryResult,
  InfoMissRatesResult,
  TellUserResult,
} from "@t3tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Argument, Command, Flag } from "effect/cli";

import { projectLocationFlags } from "./config.ts";
import { jsonFlag, printJson, reportThreadErrors, withThreadTools } from "./thread.ts";

const optional = <Key extends string, Value>(key: Key, value: Option.Option<Value>) =>
  Option.match(value, {
    onNone: () => ({}),
    onSome: (present) => ({ [key]: present }) as Record<Key, Value>,
  });

const tellCommand = Command.make("tell", {
  ...projectLocationFlags,
  kind: Flag.String("kind").pipe(Flag.withDescription("result, failure, decide, act or status.")),
  text: Flag.String("text").pipe(Flag.withDescription("What the user needs to know.")),
  about: Flag.String("about").pipe(
    Flag.withDescription("The open item it answers."),
    Flag.optional,
  ),
  key: Flag.String("key").pipe(
    Flag.withDescription("Results that supersede each other; a newer one replaces the older."),
    Flag.optional,
  ),
  ended: Flag.Boolean("ended").pipe(
    Flag.withDescription("Withdraw the card with this --key; a status needs no key."),
    Flag.withDefault(false),
  ),
  eta: Flag.String("eta").pipe(Flag.withDescription("ISO time it ends."), Flag.optional),
  etaKind: Flag.String("eta-kind").pipe(
    Flag.withDescription("known or estimate (default)."),
    Flag.optional,
  ),
  option: Flag.String("option").pipe(
    Flag.withDescription("decide: a choice, the recommended one first. Repeat it."),
    Flag.atLeast(0),
  ),
  url: Flag.String("url").pipe(Flag.withDescription("act: where the user acts."), Flag.optional),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Tell the user a result, failure, decision, action or status."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "t3 info-items cli" },
      Effect.fn("cli.infoItems.tell")(function* (tools) {
        const result = yield* tools.call(
          "tell_user",
          {
            kind: flags.kind,
            text: flags.text,
            ...optional("about", flags.about),
            ...optional("key", flags.key),
            ...(flags.ended ? { ended: true } : {}),
            ...optional("eta", flags.eta),
            ...optional("etaKind", flags.etaKind),
            ...(flags.option.length === 0 ? {} : { options: flags.option }),
            ...optional("url", flags.url),
          },
          TellUserResult,
        );
        yield* flags.json
          ? printJson(result)
          : Console.log(
              result.withdrawn === undefined
                ? `${result.itemId} ${result.state}`
                : `${result.withdrawn.itemId} withdrawn`,
            );
      }),
    ).pipe(reportThreadErrors),
  ),
);

const listCommand = Command.make("list", {
  ...projectLocationFlags,
  state: Flag.String("state").pipe(
    Flag.withDescription(
      "open: what the user sees now. all: the last month, withdrawn ones marked.",
    ),
    Flag.withDefault("open"),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List the cards agents put in front of the user."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "t3 info-items cli" },
      Effect.fn("cli.infoItems.list")(function* (tools) {
        const { items } = yield* tools.call(
          "info_item_list",
          { state: flags.state === "all" ? "all" : "open" },
          InfoItemsHistoryResult,
        );
        if (flags.json) return yield* printJson(items);
        for (const item of items) {
          const gone =
            item.withdrawn === undefined
              ? ""
              : `  [withdrawn ${item.withdrawn.at} by ${item.withdrawn.by}]`;
          const old = item.old === true ? "  [old]" : "";
          yield* Console.log(
            `${item.itemId}  ${item.createdAt}  ${item.kind}  ${item.threadId ?? "t3"}${item.key === undefined ? "" : `  key ${item.key}`}  ${item.text.slice(0, 80)}${old}${gone}`,
          );
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

const withdrawCommand = Command.make("withdraw", {
  ...projectLocationFlags,
  item: Argument.String("item").pipe(Argument.withDescription("The card's id.")),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Take a card away from every client; it stays in the history."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "t3 info-items cli" },
      Effect.fn("cli.infoItems.withdraw")(function* (tools) {
        const result = yield* tools.call(
          "tell_user",
          { kind: "result", text: "Withdrawn.", ended: true, itemId: InfoItemId.make(flags.item) },
          TellUserResult,
        );
        yield* flags.json ? printJson(result) : Console.log(`${result.itemId} withdrawn`);
      }),
    ).pipe(reportThreadErrors),
  ),
);

const ratesCommand = Command.make("rates", { ...projectLocationFlags, json: jsonFlag }).pipe(
  Command.withDescription("How often each model ends a result turn without telling the user."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, clientLabel: "t3 info-items cli" },
      Effect.fn("cli.infoItems.rates")(function* (tools) {
        const { models } = yield* tools.call("info_miss_rates", {}, InfoMissRatesResult);
        if (flags.json) return yield* printJson(models);
        for (const row of models) {
          const rate = row.resultTurns === 0 ? 0 : Math.round((100 * row.misses) / row.resultTurns);
          yield* Console.log(
            `${row.model}  ${rate} % of ${row.resultTurns}  false ${row.falsePositives}  felt today ${row.feltMissesToday}  checks ${row.checksToday}/${row.checksPerDay} today (~$${row.checkCostTodayUsd.toFixed(2)})  ${row.showing ? "showing" : "shadow"}`,
          );
        }
      }),
    ).pipe(reportThreadErrors),
  ),
);

export const infoItemsCommand = Command.make("info-items").pipe(
  Command.withDescription("What agents tell the user, and how often they forget to."),
  Command.withSubcommands([tellCommand, listCommand, withdrawCommand, ratesCommand]),
);
