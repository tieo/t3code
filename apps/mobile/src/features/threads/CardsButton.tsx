import type { AttentionDeckFilter } from "@t3tools/client-runtime/state/attention-deck";
import { useMemo } from "react";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { ControlPill } from "../../components/ui/ControlPill";
import { cardsCountAtom, cardsFilteredCountAtom } from "../../state/attention-deck";

export function CardsToolbarButton(props: {
  readonly onPress: () => void;
  readonly filter?: AttentionDeckFilter | undefined;
}) {
  const gt = useGT();
  const filter = props.filter;
  const atom = useMemo(() => (filter ? cardsFilteredCountAtom(filter) : cardsCountAtom), [filter]);
  const count = useAtomValue(atom);
  return (
    <ControlPill
      variant="pill"
      icon="square.grid.2x2"
      label={count === null ? "…" : String(count)}
      accessibilityLabel={`${gt`Cards`}, ${count === null ? gt`Loading…` : count}`}
      onPress={props.onPress}
    />
  );
}

export function CardsButton(props: {
  readonly scope?: ScopedThreadRef;
  readonly filter?: AttentionDeckFilter | undefined;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <Button
      label={gt`Cards`}
      icon="square.grid.2x2"
      onPress={() =>
        navigation.navigate(
          "Cards",
          props.scope ? { scope: props.scope } : { filter: props.filter },
        )
      }
    />
  );
}
