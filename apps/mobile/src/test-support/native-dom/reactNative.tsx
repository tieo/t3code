import { useLayoutEffect, useMemo, type ReactNode } from "react";

type A11y = {
  accessibilityRole?: string;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  accessibilityState?: {
    selected?: boolean;
    disabled?: boolean;
    checked?: boolean;
    busy?: boolean;
  };
};
type LayoutEvent = {
  nativeEvent: { layout: { x: number; y: number; width: number; height: number } };
};

export const Platform = {
  OS: "android",
  select: <T,>(map: { android?: T; default?: T }) => map.android ?? map.default,
};
export const Linking = { openSettings: async () => {}, openURL: async () => {} };
export const BackHandler = { addEventListener: () => ({ remove: () => {} }) };
export const AccessibilityInfo = { setAccessibilityFocus: (_node: number) => {} };
export const findNodeHandle = (_component: unknown): number | null => null;
export const AppState = { addEventListener: () => ({ remove: () => {} }), currentState: "active" };
export const useWindowDimensions = () =>
  useMemo(() => ({ width: 411, height: 860, scale: 1, fontScale: 1 }), []);

export function View(
  props: A11y & { children?: ReactNode; onLayout?: (event: LayoutEvent) => void },
) {
  const { onLayout } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stands in for the native layout pass that reports a view's size
  useLayoutEffect(() => {
    onLayout?.({ nativeEvent: { layout: { x: 0, y: 0, width: 411, height: 600 } } });
  }, [onLayout]);
  return (
    <div role={props.accessibilityRole} aria-label={props.accessibilityLabel}>
      {props.children}
    </div>
  );
}
export const ScrollView = View;
export function Text(props: { children?: ReactNode }) {
  return <span>{props.children}</span>;
}
export function Modal(props: { visible?: boolean; children?: ReactNode }) {
  return props.visible ? <div role="dialog">{props.children}</div> : null;
}
export function TextInput(props: {
  value?: string;
  onChangeText?: (value: string) => void;
  accessibilityLabel?: string;
  placeholder?: string;
}) {
  return (
    <input
      aria-label={props.accessibilityLabel}
      placeholder={props.placeholder}
      value={props.value}
      onChange={(event) => props.onChangeText?.(event.target.value)}
    />
  );
}
export function Pressable(
  props: A11y & {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    onKeyDown?: (event: { nativeEvent: { key: string } }) => void;
  },
) {
  const state = props.accessibilityState ?? {};
  return (
    <button
      type="button"
      role={
        props.accessibilityRole === "radio" || props.accessibilityRole === "checkbox"
          ? props.accessibilityRole
          : undefined
      }
      aria-label={props.accessibilityLabel}
      aria-checked={state.selected ?? state.checked}
      aria-busy={state.busy}
      aria-description={props.accessibilityHint}
      disabled={props.disabled}
      onClick={props.onPress}
      onKeyDown={(event) => props.onKeyDown?.({ nativeEvent: { key: event.key } })}
    >
      {props.children}
    </button>
  );
}

export function Image(props: { source?: { uri: string } }) {
  return <img alt="" src={props.source?.uri} />;
}
