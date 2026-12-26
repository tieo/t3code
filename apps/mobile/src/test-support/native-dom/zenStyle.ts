const palette = {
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
import { useMemo } from "react";

export const useZenColors = () => useMemo(() => palette, []);
