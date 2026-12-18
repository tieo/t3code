import type { ReactNode } from "react";

export function LegendList(props: {
  data: readonly unknown[];
  renderItem: (input: { item: unknown; index: number }) => ReactNode;
  ListEmptyComponent?: ReactNode;
  keyExtractor?: (item: unknown, index: number) => string;
}) {
  return (
    <div role="list">
      {props.data.length === 0
        ? props.ListEmptyComponent
        : props.data.map((item, index) => (
            <div key={props.keyExtractor?.(item, index) ?? index}>
              {props.renderItem({ item, index })}
            </div>
          ))}
    </div>
  );
}
