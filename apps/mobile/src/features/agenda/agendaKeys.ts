/**
 * Props that make a focusable view report hardware key presses on Android. React Native
 * delivers `onKeyDown` only for the keys listed in `keyDownEvents`; both props are in its
 * runtime but not in its public typings, so they travel as one untyped bag.
 */
export function agendaKeyProps(
  keys: readonly string[],
  onKey: (key: string) => void,
): Record<string, unknown> {
  return {
    focusable: true,
    keyDownEvents: keys.map((key) => ({ key })),
    onKeyDown: (event: { nativeEvent: { key: string } }) => onKey(event.nativeEvent.key),
  };
}
