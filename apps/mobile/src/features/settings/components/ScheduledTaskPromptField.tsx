import { T, useGT } from "gt-react-native";
import { View } from "react-native";
import type { ComponentProps } from "react";
import { AppText as Text } from "../../../components/ui/AppText";
import { DictationField } from "../../voice-input/DictationField";
export function ScheduledTaskPromptField(
  props: Omit<ComponentProps<typeof DictationField>, "placeholder">,
) {
  const gt = useGT();
  return (
    <View className="gap-2 border-t border-border-subtle px-4 py-3">
      <Text className="text-sm text-foreground-muted">
        <T>Prompt</T>
      </Text>
      <DictationField
        {...props}
        label={gt`Prompt`}
        placeholder={gt`What should the agent do each time?`}
      />
    </View>
  );
}
