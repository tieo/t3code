import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveStatusChips,
  formatEta,
  statusChipTitle,
  type StatusChip,
} from "@t3tools/client-runtime/state/info-items";
import type { InfoItemKind } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useLocale } from "gt-react";
import {
  ActivityIcon,
  ArrowRightIcon,
  ArrowUpRightIcon,
  CircleCheckIcon,
  ClockAlertIcon,
  SignpostIcon,
  TriangleAlertIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { Spinner } from "../ui/spinner";
import { useZenNow } from "../zen/useZenQueue";
import { InfoTick, InfoTime } from "./InfoItemParts";
import { useInfoItems } from "./useInfoItems";
import { useSeen } from "./useSeen";

const isLimit = (chip: StatusChip) => statusChipTitle(chip).kind === "limit";

function ChipIcon({ chip, className }: { chip: StatusChip; className?: string }) {
  const Icon = chip.overdue
    ? ClockAlertIcon
    : isLimit(chip)
      ? ZapIcon
      : chip.item.kind === "failure"
        ? TriangleAlertIcon
        : ActivityIcon;
  return (
    <Icon
      aria-hidden
      className={cn(
        "size-4 shrink-0",
        chip.overdue
          ? "text-warning-foreground"
          : chip.item.kind === "failure"
            ? "text-destructive"
            : isLimit(chip)
              ? "text-warning-foreground"
              : "text-muted-foreground",
        className,
      )}
    />
  );
}

function KindIcon({ kind }: { kind: InfoItemKind }) {
  const Icon =
    kind === "failure" ? TriangleAlertIcon : kind === "result" ? CircleCheckIcon : SignpostIcon;
  return <Icon aria-hidden className="mt-0.5 size-4 shrink-0" />;
}

/** A keyed state's title: `deploy:staging` reads "deploy staging", a usage limit "Codex limit". */
function useChipTitle() {
  const gt = useGT();
  return (chip: StatusChip) => {
    const title = statusChipTitle(chip);
    return title.kind === "limit" ? gt`${{ provider: title.provider }} limit` : title.text;
  };
}

function useEta() {
  const locale = useLocale();
  const now = Date.parse(useZenNow());
  return (eta: string, etaKind: "known" | "estimate" | undefined) =>
    formatEta({ eta, etaKind: etaKind ?? "estimate", now, locale });
}

function StatusChipButton({ chip, fill = false }: { chip: StatusChip; fill?: boolean }) {
  const gt = useGT();
  const title = useChipTitle()(chip);
  const eta = useEta();
  const { attach } = useSeen(chip.item);
  const unseen = chip.item.state === "stored" || chip.item.state === "delivered";
  const [open, setOpen] = useState(false);
  const when = chip.item.eta ? eta(chip.item.eta, chip.item.etaKind) : null;
  const detail = isLimit(chip)
    ? when === null
      ? null
      : gt`until ${{ time: when }}`
    : when === null
      ? chip.item.text
      : gt`${{ text: chip.item.text }} · ${{ time: when }}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <button
            type="button"
            ref={attach}
            aria-label={gt`Show the history of ${{ title }}`}
            className={cn(
              fill ? "w-full" : "max-w-60 shrink-0",
              "flex h-11 cursor-pointer items-center gap-2 rounded-xl border bg-card ps-2.5 pe-3 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              chip.overdue ? "border-warning/70" : unseen ? "border-info/55" : "border-border",
            )}
          />
        }
      >
        <ChipIcon chip={chip} />
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="truncate text-xs font-medium text-foreground">{title}</span>
          {detail !== null ? (
            <span
              className={cn(
                "truncate text-2xs tabular-nums",
                chip.overdue ? "text-warning-foreground" : "text-muted-foreground",
              )}
            >
              {detail}
            </span>
          ) : null}
        </span>
      </PopoverTrigger>
      <PopoverPopup width="md" align="start" touchBackdrop>
        <StatusChipDetails chip={chip} title={title} onClose={() => setOpen(false)} />
      </PopoverPopup>
    </Popover>
  );
}

/** A keyed state's history: now, what came before, and how its eta moved. */
function StatusChipDetails({
  chip,
  title,
  onClose,
}: {
  chip: StatusChip;
  title: string;
  onClose: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const eta = useEta();
  const dismiss = useAtomCommand(serverEnvironment.dismissInfoKey);
  const [dismissing, setDismissing] = useState(false);
  const { item } = chip;
  const history = item.etaHistory ?? [];
  const onDismiss = async () => {
    setDismissing(true);
    const result = await dismiss({ environmentId: chip.environmentId, input: { key: chip.key } });
    setDismissing(false);
    if (result._tag !== "Failure") onClose();
  };
  return (
    <div className="flex flex-col gap-3">
      <div className="flex min-w-0 items-center gap-2">
        <ChipIcon chip={chip} />
        <PopoverTitle className="min-w-0">{title}</PopoverTitle>
        <code className="ms-auto shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
          {chip.key}
        </code>
      </div>
      <ol className="m-0 flex list-none flex-col p-0">
        <li className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-2 py-2 text-sm text-foreground">
          <KindIcon kind={item.kind} />
          <span className="whitespace-pre-wrap wrap-anywhere">{item.text}</span>
          <span className="flex items-center gap-1.5 pt-0.5 text-xs text-muted-foreground">
            <InfoTime at={item.createdAt} />
            <InfoTick state={item.state} />
          </span>
        </li>
        {(item.earlier ?? []).map((earlier) => (
          <li
            key={`${earlier.at}:${earlier.text}`}
            className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] items-start gap-2 border-t border-border/60 py-2 text-sm text-muted-foreground"
          >
            <KindIcon kind={earlier.kind} />
            <span className="whitespace-pre-wrap wrap-anywhere">{earlier.text}</span>
            <InfoTime at={earlier.at} className="pt-0.5 text-xs" />
          </li>
        ))}
      </ol>
      {item.eta !== undefined ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
          <ClockAlertIcon
            aria-label={gt`Expected end`}
            role="img"
            className={cn("size-3.5", chip.overdue && "text-warning-foreground")}
          />
          {history.map((change) => (
            <span key={change.at} className="flex items-center gap-2">
              <s className="decoration-muted-foreground/60">{eta(change.eta, change.etaKind)}</s>
              <ArrowRightIcon aria-hidden className="size-3" />
            </span>
          ))}
          <span className={cn("text-foreground", chip.overdue && "text-warning-foreground")}>
            {eta(item.eta, item.etaKind)}
          </span>
        </div>
      ) : null}
      <div className="flex gap-2">
        {item.threadId !== null ? (
          <Button
            size="sm"
            variant="outline"
            className="flex-1"
            onClick={() => {
              onClose();
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(chip.environmentId, item.threadId!)),
              });
            }}
          >
            <ArrowUpRightIcon />
            <T>Open the thread</T>
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          className="flex-1"
          disabled={dismissing}
          title={gt`Remove this from the strip`}
          onClick={() => void onDismiss()}
        >
          {dismissing ? <Spinner /> : <XIcon />}
          <T context="verb, removes a status from the strip">Dismiss</T>
        </Button>
      </div>
    </div>
  );
}

/** The keyed states agents report, one chip each; the ones needing attention first. */
/** `grid`: the sidebar's narrow column shows two slots per row instead of one long scrolling row. */
export function StatusStrip({ className, grid = false }: { className?: string; grid?: boolean }) {
  const gt = useGT();
  const { items } = useInfoItems();
  const now = Date.parse(useZenNow());
  const chips = deriveStatusChips(items, now);
  if (chips.length === 0) return null;
  return (
    <div
      role="list"
      aria-label={gt`Status`}
      className={cn(
        grid
          ? "grid max-h-24 grid-cols-2 gap-1.5 overflow-y-auto [scrollbar-width:none]"
          : "flex gap-1.5 overflow-x-auto [scrollbar-width:none]",
        className,
      )}
    >
      {chips.map((chip) => (
        <div
          role="listitem"
          key={`${chip.environmentId}:${chip.key}`}
          className={grid ? "min-w-0" : "shrink-0"}
        >
          <StatusChipButton chip={chip} fill={grid} />
        </div>
      ))}
    </div>
  );
}
