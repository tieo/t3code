import { useAtomValue } from "@effect/atom-react";
import { agendaScanProgress } from "@t3tools/client-runtime/state/agenda-answered";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** Runs a scan while mounted and shows how far it is, then how it ended. */
export function AgendaScan(props: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const result = useAtomValue(
    serverEnvironment.agendaAssistantScanLive({ environmentId: props.environmentId, input: {} }),
  );
  const scan = result._tag === "Success" ? agendaScanProgress(result.value) : null;
  const failedToStart = result._tag === "Failure";
  const title =
    failedToStart || scan?.state === "failed"
      ? m(msg("The scan failed"))
      : scan?.state === "done"
        ? m(msg("Scan finished"))
        : m(msg("Scanning sessions"));
  return (
    <View layout={{ paddingHorizontal: 16, paddingVertical: 6, gap: 4 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <View layout={{ flex: 1 }}>
          <Text fontSize={15} color={theme.foreground} numberOfLines={1}>
            {title}
          </Text>
        </View>
        <Pressable
          onPress={props.onClose}
          layout={{ width: 48, height: 48, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="xmark" size={16} color={theme.secondary} />
        </Pressable>
      </View>
      {scan && !failedToStart && (
        <>
          <View layout={{ height: 4 }} style={{ background: theme.card }}>
            <View
              layout={{ height: 4, width: `${Math.round((scan.fraction ?? 0) * 100)}%` }}
              style={{ background: theme.primary }}
            />
          </View>
          <Text fontSize={13} color={theme.secondary}>
            {m(
              msg`${{ read: scan.read }} of ${{ passes: scan.passes }} read, ${{ failed: scan.failed }} failed, ${{ changed: scan.changed }} changed`,
            )}
          </Text>
          {scan.reason && (
            <Text fontSize={13} color={theme.warningForeground}>
              {scan.reason}
            </Text>
          )}
        </>
      )}
    </View>
  );
}
