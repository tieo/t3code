import { useAtomValue } from "@effect/atom-react";
import { agendaScanProgress } from "@t3tools/client-runtime/state/agenda-answered";
import { useGT } from "gt-react-native";
import { ActivityIndicator, Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { serverEnvironment } from "../../state/server";
import { useZenColors } from "../zen-overview/ZenStyle";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** Runs a scan while mounted and shows how far it is, then how it ended. */
export function AgendaScan(props: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const colors = useZenColors();
  const result = useAtomValue(
    serverEnvironment.agendaAssistantScanLive({ environmentId: props.environmentId, input: {} }),
  );
  const scan = result._tag === "Success" ? agendaScanProgress(result.value) : null;
  const failedToStart = result._tag === "Failure";
  const title =
    failedToStart || scan?.state === "failed"
      ? gt`The scan failed`
      : scan?.state === "done"
        ? gt`Scan finished`
        : gt`Scanning sessions`;
  return (
    <View className="gap-1 px-4 py-2" accessibilityRole="progressbar">
      <View className="flex-row items-center gap-2">
        <Text className="flex-1" numberOfLines={1} style={{ color: colors.ink }}>
          {title}
        </Text>
        {scan?.state === "running" || (!scan && !failedToStart) ? (
          <ActivityIndicator accessibilityLabel={gt`Scan progress`} />
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Close`}
          className="size-10 items-center justify-center"
          onPress={props.onClose}
        >
          <SymbolView name="xmark" size={16} tintColor={colors.muted} />
        </Pressable>
      </View>
      {scan && !failedToStart ? (
        <>
          <View
            className="h-1 overflow-hidden rounded-full"
            style={{ backgroundColor: colors.panel }}
          >
            <View
              className="h-1"
              style={{
                width: `${Math.round((scan.fraction ?? 0) * 100)}%`,
                backgroundColor: colors.zen,
              }}
            />
          </View>
          <Text style={{ fontSize: 13, color: colors.muted }}>
            {gt`${{ read: scan.read }} of ${{ passes: scan.passes }} read, ${{ failed: scan.failed }} failed, ${{ changed: scan.changed }} changed`}
          </Text>
          {scan.reason ? (
            <Text style={{ fontSize: 13, color: colors.gold }}>{scan.reason}</Text>
          ) : null}
        </>
      ) : null}
    </View>
  );
}
