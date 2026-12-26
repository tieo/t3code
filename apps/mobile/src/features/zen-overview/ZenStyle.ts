import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

const night = {
  zen: "#bac2ff",
  wash: "#2b3050",
  gold: "#ffcb81",
  red: "#ffa299",
  mint: "#78e1be",
  selected: "#19332e",
  panel: "#1b2025",
  muted: "#a3adb7",
  line: "#2b3036",
  ink: "#f2f5f8",
  bg: "#111417",
  primaryText: "#09241c",
};
const day = {
  zen: "#444cbe",
  wash: "#e6e9ff",
  gold: "#8a5000",
  red: "#af3026",
  mint: "#00694f",
  selected: "#e1f6ef",
  panel: "#f0f3f7",
  muted: "#556170",
  line: "#dce1ea",
  ink: "#171b28",
  bg: "#ffffff",
  primaryText: "#ffffff",
};
export function useZenColors() {
  return useAppearancePreferences().themeAppearance === "dark" ? night : day;
}
