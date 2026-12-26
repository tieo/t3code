export function EmptyState(props: { title: string; detail: string }) {
  return (
    <p data-empty>
      {props.title}
      {props.detail}
    </p>
  );
}
