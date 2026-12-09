import {
  formatEta,
  type StatusChip,
  statusChipTitle,
} from "@t3tools/client-runtime/state/info-items";
import { msg } from "gt-i18n";
import { createContext, useContext, useEffect, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { createListDataSource, List, type ListRenderers, Text, View } from "nitro-ui-renderer";

import { type MessageResolver, useLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

const CHIP_HEIGHT = 44;

/** A slot's icon: overdue, failed, a T3 usage limit, or a state still going on. */
export function statusChipIcon(chip: StatusChip): string {
  if (chip.overdue) return "clock.badge.exclamationmark";
  if (chip.item.kind === "failure") return "exclamationmark.triangle";
  if (chip.item.source === "t3" && chip.key.startsWith("limit:")) return "bolt";
  return "waveform.path.ecg";
}

export function statusChipLabel(chip: StatusChip, m: MessageResolver): string {
  const title = statusChipTitle(chip);
  return title.kind === "limit"
    ? m(
        msg({
          context: "status slot title, a provider's usage limit",
        })`${{ provider: title.provider }} limit`,
      )
    : title.text;
}

/** The slot's second line: its words (a limit's are its title), then when it ends. */
export function statusChipDetail(chip: StatusChip, now: number, locale: string): string {
  const eta =
    chip.item.eta === undefined
      ? null
      : formatEta({ eta: chip.item.eta, etaKind: chip.item.etaKind ?? "estimate", now, locale });
  const words = statusChipTitle(chip).kind === "limit" ? null : chip.item.text;
  return [words, eta].filter((part) => part !== null).join(" · ");
}

const chipKey = (chip: StatusChip) => `${chip.environmentId}\n${chip.key}`;

const ChipsContext = createContext<{
  readonly chips: ReadonlyMap<string, StatusChip>;
  readonly now: number;
}>({ chips: new Map(), now: 0 });

function ChipCell(props: { readonly chipKey: string; readonly last: boolean }) {
  const theme = useTheme();
  const m = useMessages();
  const locale = useLocale();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { chips, now } = useContext(ChipsContext);
  const chip = chips.get(props.chipKey);
  if (chip === undefined) return null;
  const tint = chip.overdue
    ? theme.warning
    : chip.item.kind === "failure"
      ? theme.danger
      : theme.iconMuted;
  return (
    <View layout={{ paddingRight: props.last ? 0 : 6, justifyContent: "center" }}>
      <Pressable
        onPress={() =>
          navigation.push("InfoChip", { environmentId: chip.environmentId, key: chip.key })
        }
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          height: CHIP_HEIGHT,
          maxWidth: 240,
          paddingLeft: 10,
          paddingRight: 12,
          borderWidth: 1,
        }}
        style={{
          background: theme.card,
          borderColor: chip.overdue ? theme.warning : theme.border,
          cornerRadius: 12,
        }}
      >
        <Icon name={statusChipIcon(chip)} size={16} color={tint} />
        <View layout={{ flexShrink: 1 }}>
          <Text fontSize={13} fontWeight="bold" color={theme.foreground} numberOfLines={1}>
            {statusChipLabel(chip, m)}
          </Text>
          <Text
            fontSize={12}
            color={chip.overdue ? theme.warning : theme.secondary}
            numberOfLines={1}
          >
            {statusChipDetail(chip, now, locale)}
          </Text>
        </View>
      </Pressable>
    </View>
  );
}

type ChipRows = { chip: { readonly chipKey: string; readonly last: boolean } };

const renderers: ListRenderers<ChipRows> = {
  chip: ({ item }) => <ChipCell chipKey={item.data.chipKey} last={item.data.last} />,
};

/** B1/B5: the keyed states agents keep the user posted on, sideways, attention first. */
export function StatusStrip(props: {
  readonly chips: ReadonlyArray<StatusChip>;
  readonly now: number;
}) {
  const [rows] = useState(() =>
    createListDataSource<ChipRows>({
      isContentEqualByType: {
        chip: (left, right) =>
          left.data.chipKey === right.data.chipKey && left.data.last === right.data.last,
      },
    }),
  );
  const keys = props.chips.map(chipKey);
  const signature = keys.join("\0");
  // The native List owns its rows; content changes reach the cells through context.
  useEffect(() => {
    const next = signature === "" ? [] : signature.split("\0");
    rows.replaceData(
      next.map((key, index) => ({
        type: "chip" as const,
        key,
        data: { chipKey: key, last: index === next.length - 1 },
      })),
    );
  }, [signature, rows]);
  if (props.chips.length === 0) return null;
  return (
    <ChipsContext.Provider
      value={{ chips: new Map(props.chips.map((chip) => [chipKey(chip), chip])), now: props.now }}
    >
      <List
        horizontal
        showsHorizontalScrollIndicator={false}
        dataSource={rows}
        renderers={renderers}
        estimatedItemSize={160}
        contentPadding={{ left: 16, right: 16 }}
        layout={{ flex: undefined, height: CHIP_HEIGHT, marginTop: 4, marginBottom: 8 }}
      />
    </ChipsContext.Provider>
  );
}
