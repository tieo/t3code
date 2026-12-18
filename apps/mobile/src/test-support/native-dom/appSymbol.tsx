export function SymbolView(props: { name: string | { ios: string } }) {
  return <i data-icon={typeof props.name === "string" ? props.name : props.name.ios} />;
}
