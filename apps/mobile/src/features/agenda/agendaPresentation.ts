import { Platform, ToastAndroid } from "react-native";

/** Long press shows an element's own hover text. */
export function showTooltip(text: string) {
  if (Platform.OS === "android") ToastAndroid.show(text, ToastAndroid.SHORT);
}
