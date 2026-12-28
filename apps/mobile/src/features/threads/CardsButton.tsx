import { useNavigation } from "@react-navigation/native";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT } from "gt-react-native";
import { Button } from "../../components/ui/Button";

export function CardsButton(props: { readonly scope?: ScopedThreadRef }) {
  const gt = useGT();
  const navigation = useNavigation();
  return (
    <Button
      label={gt`Cards`}
      icon="square.grid.2x2"
      onPress={() => navigation.navigate("Cards", props.scope ? { scope: props.scope } : {})}
    />
  );
}
