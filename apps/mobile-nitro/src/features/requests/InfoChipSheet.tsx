import { useAtomValue } from "@effect/atom-react";
import { deriveStatusChips, formatEta } from "@t3tools/client-runtime/state/info-items";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type InfoItemKind } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { appearanceTypographyAtom } from "../../ui/fonts.ts";
import { Icon } from "../../ui/Icon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { NO_THREAD_SHELL, useMinuteNow } from "./RequestCards.tsx";
import { infoItemsAtom } from "./requestsState.ts";
import { statusChipIcon, statusChipLabel } from "./StatusStrip.tsx";

const KIND_ICON: Record<InfoItemKind, string> = {
  result: "checkmark.circle",
  failure: "exclamationmark.triangle",
  decide: "signpost.right",
  act: "arrow.up.right.circle",
  status: "clock",
  secret: "key",
};

function HistoryRow(props: {
  readonly icon: string;
  readonly iconColor: string;
  readonly text: string;
  readonly at: string;
  readonly current?: boolean;
}) {
  const theme = useTheme();
  const locale = useLocale();
  const now = useMinuteNow();
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "flex-start",
        gap: 10,
        paddingTop: 6,
        paddingBottom: 6,
      }}
    >
      <Icon name={props.icon} size={15} color={props.iconColor} />
      <Text
        fontSize={14}
        color={props.current === true ? theme.foreground : theme.secondary}
        numberOfLines={0}
        layout={{ flex: 1 }}
      >
        {props.text}
      </Text>
      <Text fontSize={12} color={theme.secondary}>
        {formatEta({ eta: props.at, etaKind: "known", now, locale })}
      </Text>
    </View>
  );
}

/** B5: one status slot, its earlier states and how its end time moved, opened from the strip. */
export function InfoChipSheet() {
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { environmentId, key } = useRoute().params as DetailRoutes["InfoChip"];
  const now = useMinuteNow();
  const read = useAtomValue(infoItemsAtom);
  const chip = deriveStatusChips(read.items, now).find(
    (candidate) => candidate.environmentId === environmentId && candidate.key === key,
  );
  const typography = useAtomValue(appearanceTypographyAtom);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const threadId = chip?.item.threadId ?? null;
  const shell = useAtomValue(
    threadId === null
      ? NO_THREAD_SHELL
      : environmentThreadShells.threadShellAtom({ environmentId, threadId }),
  );
  const [dismissing, setDismissing] = useState(false);

  if (chip === undefined) {
    return (
      <View
        layout={{ flex: 1, alignItems: "center", paddingTop: 32 }}
        style={{ background: theme.sheet }}
      >
        <Text fontSize={15} color={theme.secondary}>
          {m(msg("This state has ended."))}
        </Text>
      </View>
    );
  }
  const { item } = chip;
  const tint = chip.overdue ? theme.warning : item.kind === "failure" ? theme.danger : theme.icon;
  const etaFormat = (eta: string, etaKind: "known" | "estimate") =>
    formatEta({ eta, etaKind, now, locale });
  const history = item.etaHistory ?? [];
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.sheet }}>
      <ScrollPage paddingTop={16} paddingBottom={24} paddingHorizontal={20} gap={12}>
        <View key="header" layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
          <Icon name={statusChipIcon(chip)} size={20} color={tint} />
          <Text
            fontSize={17}
            fontWeight="bold"
            color={theme.foreground}
            numberOfLines={1}
            layout={{ flexShrink: 1 }}
          >
            {statusChipLabel(chip, m)}
          </Text>
          <View
            layout={{ paddingLeft: 6, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}
            style={{ background: theme.subtle, cornerRadius: 6 }}
          >
            <Text
              fontSize={12}
              color={theme.secondary}
              numberOfLines={1}
              {...(typography.monoFont === undefined ? {} : { font: typography.monoFont })}
            >
              {chip.key}
            </Text>
          </View>
        </View>
        <View key="history">
          <HistoryRow
            icon={KIND_ICON[item.kind]}
            iconColor={tint}
            text={item.text}
            at={item.createdAt}
            current
          />
          {(item.earlier ?? []).map((earlier) => (
            <HistoryRow
              key={`${earlier.at}:${earlier.text}`}
              icon={KIND_ICON[earlier.kind]}
              iconColor={earlier.kind === "failure" ? theme.danger : theme.iconMuted}
              text={earlier.text}
              at={earlier.at}
            />
          ))}
        </View>
        {item.eta === undefined ? null : (
          <View key="eta" layout={{ gap: 6 }}>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <Icon
                name={chip.overdue ? "clock.badge.exclamationmark" : "clock"}
                size={15}
                color={chip.overdue ? theme.warning : theme.iconMuted}
              />
              {history.map((change) => (
                <View
                  key={change.at}
                  layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}
                >
                  <Text fontSize={13} color={theme.muted}>
                    {etaFormat(change.eta, change.etaKind)}
                  </Text>
                  <Icon name="arrow.right" size={11} color={theme.iconMuted} />
                </View>
              ))}
              <Text
                fontSize={13}
                fontWeight="medium"
                color={chip.overdue ? theme.warning : theme.foreground}
              >
                {etaFormat(item.eta, item.etaKind ?? "estimate")}
              </Text>
            </View>
          </View>
        )}
        <View key="actions" layout={{ flexDirection: "row", gap: 8, paddingTop: 6 }}>
          {threadId === null ? null : (
            <Button
              compact
              icon="arrow.up.right"
              label={m(msg("Open the thread"))}
              onPress={() =>
                navigation.replace("Thread", {
                  environmentId,
                  threadId,
                  title: shell?.title || m(msg("Untitled thread")),
                  subtitle: "",
                })
              }
            />
          )}
          <Button
            compact
            icon="xmark"
            label={m(msg({ context: "button, removes a status slot from the strip" })`Dismiss`)}
            disabled={!canOperate || dismissing}
            onPress={() => {
              setDismissing(true);
              void runAtomCommand(appAtomRegistry, serverEnvironment.dismissInfoKey, {
                environmentId,
                input: { key },
              }).then((result) => {
                if (result._tag === "Success") navigation.goBack();
                else {
                  setDismissing(false);
                  void showAlert(m(msg("Could not dismiss it")), "");
                }
              });
            }}
          />
        </View>
      </ScrollPage>
    </View>
  );
}
