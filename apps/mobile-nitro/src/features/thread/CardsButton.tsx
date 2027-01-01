import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Button } from "../../ui/Button.tsx";

export function CardsButton(props: { scope: ScopedThreadRef }) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const m = useMessages();
  return (
    <Button
      fullWidth
      label={m(msg("Cards"))}
      icon="square.stack.3d.up"
      onPress={() => navigation.push("Cards", { scope: props.scope })}
    />
  );
}
