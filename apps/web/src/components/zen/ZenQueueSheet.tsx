import type { ZenItemKind } from "@t3tools/client-runtime/state/zen-queue";
import { T, Var } from "gt-react";
import {
  CornerDownRightIcon,
  EyeIcon,
  MessageCircleQuestionIcon,
  ShieldIcon,
  type LucideIcon,
} from "lucide-react";

import { useMediaQuery } from "~/hooks/useMediaQuery";
import { cn } from "~/lib/utils";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { Sheet, SheetPopup, SheetTitle } from "../ui/sheet";

export interface ZenQueueRow {
  readonly key: string;
  readonly kind: ZenItemKind;
  readonly text: string;
}

export interface ZenQueueGroup {
  readonly key: string;
  readonly project: ProjectFaviconProject | null;
  readonly title: string;
  readonly rows: ReadonlyArray<ZenQueueRow>;
}

const KIND_ICON: Record<ZenItemKind, LucideIcon> = {
  approval: ShieldIcon,
  question: MessageCircleQuestionIcon,
  openItem: CornerDownRightIcon,
  reply: EyeIcon,
};

/** Everything waiting, grouped by project; a row goes to its item. */
export function ZenQueueSheet({
  open,
  groups,
  currentKey,
  focusGroupKey,
  onOpenChange,
  onSelect,
}: {
  open: boolean;
  groups: ReadonlyArray<ZenQueueGroup>;
  currentKey: string | null;
  /** The project to scroll to when the sheet opens from a project link. */
  focusGroupKey: string | null;
  onOpenChange: (open: boolean) => void;
  onSelect: (key: string) => void;
}) {
  const phone = useMediaQuery("max-sm");
  const count = groups.reduce((total, group) => total + group.rows.length, 0);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup
        side={phone ? "bottom" : "right"}
        className={cn(phone ? "h-[86dvh]" : "sm:max-w-110")}
      >
        <div className="flex items-baseline gap-2.5 py-3.5 ps-5 pe-14">
          <SheetTitle>
            <T>Waiting</T>
          </SheetTitle>
          <span className="text-sm text-muted-foreground tabular-nums">
            <T>
              <Var>{count}</Var> in <Var>{groups.length}</Var> projects
            </T>
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-6">
          {groups.map((group) => (
            <section
              key={group.key}
              ref={(element) => {
                if (element && group.key === focusGroupKey)
                  element.scrollIntoView({ block: "start" });
              }}
              aria-label={group.title}
            >
              <h3 className="flex items-center gap-2 px-3 pt-4 pb-1.5 text-sm font-normal text-muted-foreground">
                {group.project ? (
                  <ProjectFavicon project={group.project} className="size-3.5 shrink-0" />
                ) : null}
                <span className="truncate">{group.title}</span>
                <span className="ms-auto tabular-nums">{group.rows.length}</span>
              </h3>
              {group.rows.map((row) => {
                const Icon = KIND_ICON[row.kind];
                const current = row.key === currentKey;
                return (
                  <button
                    key={row.key}
                    type="button"
                    aria-current={current}
                    onClick={() => onSelect(row.key)}
                    className={cn(
                      "grid w-full grid-cols-[1rem_minmax(0,1fr)] gap-2.5 rounded-lg px-3 py-2 text-start text-sm leading-snug outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                      current
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    <Icon className="mt-0.5 size-3.5 text-muted-foreground" aria-hidden />
                    <span className="line-clamp-2 wrap-anywhere">{row.text}</span>
                  </button>
                );
              })}
            </section>
          ))}
        </div>
      </SheetPopup>
    </Sheet>
  );
}
