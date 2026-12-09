import { formatEta } from "@t3tools/client-runtime/state/info-items";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, type InfoItemKind } from "@t3tools/contracts";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { ScrollView, View } from "react-native";

import { RelativeTime } from "../../components/RelativeTime";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useSheetContentBottomInset } from "../../components/ui/useBarInset";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { statusChipIcon, useStatusChipTitle } from "./StatusStrip";
import { useRequests } from "./useRequests";

export type RequestStatusParams = {
  readonly environmentId: string;
  readonly key: string;
};

const KIND_ICONS: Record<InfoItemKind, AppSymbolName> = {
  result: "checkmark.circle",
  failure: "exclamationmark.triangle",
  decide: "signpost.right",
  act: "signpost.right",
  status: "clock",
  secret: "person.crop.circle",
};

function HistoryRow(props: {
  readonly kind: InfoItemKind;
  readonly text: string;
  readonly at: string;
  readonly current?: boolean;
}) {
  return (
    <View className="flex-row gap-2 py-1.5">
      <SymbolView
        name={KIND_ICONS[props.kind]}
        size={15}
        tintColorClassName={
          props.kind === "failure" ? "accent-danger-foreground" : "accent-icon-muted"
        }
      />
      <Text
        textRole="footnote"
        className={props.current ? "flex-1 text-foreground" : "flex-1 text-foreground-muted"}
      >
        {props.text}
      </Text>
      <Text textRole="caption" className="text-foreground-muted">
        <RelativeTime timestamp={props.at} />
      </Text>
    </View>
  );
}

/** One status slot: what it says now, what it said before, and how its eta moved. */
export function RequestStatusSheet({ route }: StaticScreenProps<RequestStatusParams>) {
  const navigation = useNavigation();
  const gt = useGT();
  const locale = useFormattingLocale();
  const bottomInset = useSheetContentBottomInset();
  const titleOf = useStatusChipTitle();
  const { chips, now } = useRequests();
  const environmentId = EnvironmentId.make(route.params.environmentId);
  const chip = chips.find(
    (candidate) => candidate.environmentId === environmentId && candidate.key === route.params.key,
  );
  const dismiss = useAtomCommand(serverEnvironment.dismissInfoKey, {
    label: "info key dismiss",
    reportFailure: false,
  });
  const [dismissing, setDismissing] = useState(false);
  const close = () => navigation.goBack();
  const dismissKey = async () => {
    setDismissing(true);
    const result = await dismiss({ environmentId, input: { key: route.params.key } });
    setDismissing(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(gt`Could not dismiss it`, String(squashAtomCommandFailure(result)));
      return;
    }
    close();
  };
  const eta = (at: string, kind: "known" | "estimate") =>
    formatEta({ eta: at, etaKind: kind, now, locale });
  const threadId = chip?.item.threadId ?? null;
  return (
    <View collapsable={false} className="flex-1 bg-sheet">
      <SheetHeader title={chip === undefined ? route.params.key : titleOf(chip)} onClose={close} />
      <ScreenContent>
        <ScrollView
          nestedScrollEnabled
          className="flex-1"
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="gap-4 px-4 pt-2"
          contentContainerStyle={{ paddingBottom: bottomInset }}
        >
          <View className="flex-row items-center gap-2">
            {chip === undefined ? null : (
              <SymbolView name={statusChipIcon(chip)} size={18} tintColorClassName="accent-icon" />
            )}
            <View className="rounded-md bg-subtle px-1.5 py-0.5">
              <Text textRole="caption" className="font-mono text-foreground-secondary">
                {route.params.key}
              </Text>
            </View>
          </View>
          {chip === undefined ? (
            // The server drops a slot whose state ended; the sheet says so instead of going blank.
            <Text textRole="footnote" className="text-foreground-muted">
              {gt`This state has ended.`}
            </Text>
          ) : (
            <>
              <View>
                <HistoryRow
                  kind={chip.item.kind}
                  text={chip.item.text}
                  at={chip.item.createdAt}
                  current
                />
                {(chip.item.earlier ?? []).map((earlier) => (
                  <HistoryRow
                    key={`${earlier.at}:${earlier.text}`}
                    kind={earlier.kind}
                    text={earlier.text}
                    at={earlier.at}
                  />
                ))}
              </View>
              {chip.item.eta === undefined ? null : (
                <View className="flex-row flex-wrap items-center gap-1.5">
                  <SymbolView
                    name={chip.overdue ? "clock.badge.exclamationmark" : "clock"}
                    size={15}
                    tintColorClassName={
                      chip.overdue ? "accent-warning-foreground" : "accent-icon-muted"
                    }
                  />
                  {(chip.item.etaHistory ?? []).map((change) => (
                    <View key={change.at} className="flex-row items-center gap-1.5">
                      <Text textRole="footnote" className="text-foreground-muted line-through">
                        {eta(change.eta, change.etaKind)}
                      </Text>
                      <SymbolView
                        name="arrow.right"
                        size={12}
                        tintColorClassName="accent-icon-muted"
                      />
                    </View>
                  ))}
                  <Text textRole="footnote" className="text-foreground">
                    {eta(chip.item.eta, chip.item.etaKind ?? "estimate")}
                  </Text>
                </View>
              )}
            </>
          )}
          <View className="flex-row gap-2">
            {threadId === null ? null : (
              <View className="flex-1">
                <Button
                  tone="secondary"
                  fullWidth
                  icon="arrow.up.right"
                  label={gt`Open the thread`}
                  onPress={() =>
                    navigation.dispatch(StackActions.replace("Thread", { environmentId, threadId }))
                  }
                />
              </View>
            )}
            {chip === undefined ? null : (
              <View className="flex-1">
                <Button
                  tone="secondary"
                  fullWidth
                  icon="xmark"
                  label={gt({ context: "verb, removes a status slot" })`Dismiss`}
                  loading={dismissing}
                  onPress={() => void dismissKey()}
                />
              </View>
            )}
          </View>
        </ScrollView>
      </ScreenContent>
    </View>
  );
}
