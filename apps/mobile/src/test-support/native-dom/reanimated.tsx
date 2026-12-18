import { useMemo, useState, type ReactNode } from "react";

const View = (props: { children?: ReactNode }) => <div>{props.children}</div>;
export default { View };
export const runOnJS = <Args extends unknown[]>(fn: (...args: Args) => void) => fn;
export const useAnimatedStyle = () => useMemo(() => ({}), []);
export const useSharedValue = <T,>(initial: T) =>
  useState(() => ({ value: initial, get: () => initial, set: () => {} }))[0];
