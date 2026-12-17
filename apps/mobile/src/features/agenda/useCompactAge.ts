import { useGT } from "gt-react-native";

/** Words for an age: minutes, then hours, then days. */
export function useCompactAge() {
  const gt = useGT();
  return (minutes: number) => {
    const count = Math.max(0, Math.floor(minutes));
    if (count < 60) return gt`${{ count }}m`;
    if (count < 48 * 60) return gt`${{ count: Math.floor(count / 60) }}h`;
    return gt`${{ count: Math.floor(count / (24 * 60)) }}d`;
  };
}
