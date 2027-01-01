import { reportShownFailure } from "@t3tools/client-runtime/errorReporting";
import { getMessages, msg } from "gt-react-native";
import { Alert, type AlertButton } from "react-native";

import type { ConfirmDialogRequest, TextInputDialogRequest } from "./Dialog.types";
import { setPromptOpen } from "./openPrompt";

export type { ConfirmDialogRequest, TextInputDialogRequest } from "./Dialog.types";

/** A failure to tell the user. Without a choice to make it is reported; news is `notice`. */
export function alert(...args: Parameters<typeof Alert.alert>): void {
  const [title, message, buttons] = args;
  if ((buttons?.length ?? 0) <= 1) reportShownFailure("alert", title, message);
  Alert.alert(...args);
}

/** An alert for something that went well. */
export function notice(...args: Parameters<typeof Alert.alert>): void {
  Alert.alert(...args);
}

export async function choose(title: string, choices: readonly AlertButton[]): Promise<void> {
  const m = await getMessages();
  Alert.alert(title, undefined, [...choices, { text: m(msg("Cancel")), style: "cancel" }]);
}

export async function confirm(request: ConfirmDialogRequest): Promise<void> {
  const m = await getMessages();
  Alert.alert(request.title, request.message, [
    { text: request.cancelText ?? m(msg("Cancel")), style: "cancel", onPress: request.onCancel },
    {
      text: request.confirmText,
      style: request.destructive ? "destructive" : "default",
      onPress: request.onConfirm,
    },
  ]);
}

export async function prompt(request: TextInputDialogRequest): Promise<void> {
  const m = await getMessages();
  setPromptOpen(true);
  Alert.prompt(
    request.title,
    request.message,
    [
      {
        text: request.cancelText ?? m(msg("Cancel")),
        style: "cancel",
        onPress: () => {
          setPromptOpen(false);
          request.onCancel?.();
        },
      },
      {
        text: request.confirmText,
        onPress: (value) => {
          setPromptOpen(false);
          request.onConfirm(value ?? "");
        },
      },
    ],
    "plain-text",
    request.initialValue,
  );
}

export function Host() {
  return null;
}
