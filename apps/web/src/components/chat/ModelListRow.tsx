import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { T, useGT } from "gt-react";
import { memo } from "react";
import { CheckIcon, StarIcon } from "lucide-react";
import { getDisplayModelName } from "./providerIconUtils";
import { ComboboxItem } from "../ui/combobox";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Kbd } from "../ui/kbd";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { modelPickerModelKey } from "./modelPickerKeys";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { ModelUsageBadge } from "@t3tools/shared/usageLimitsCopy";
import { CircleAlertIcon, CircleHelpIcon } from "lucide-react";

export const ModelListRow = memo(function ModelListRow(props: {
  index: number;
  slug: string;
  name: string;
  subProvider?: string | undefined;
  /** Off under a heading that already names the sub-provider. */
  showSubProvider: boolean;
  instanceId: ProviderInstanceId;
  driverKind: ProviderDriverKind;
  providerDisplayName: string;
  providerAccentColor?: string | undefined;
  providerBadgeIcon?: string | undefined;
  acpRegistryAgentId?: string | undefined;
  acpRegistryIconUrl?: string | undefined;
  isFavorite: boolean;
  /** In Favorites every row is starred, so the star shows only on hover. */
  favoriteStarOnHover?: boolean;
  isSelected: boolean;
  /** Marks this instance apart from another of the same provider. */
  showInstanceBadge: boolean;
  providerBadgeText?: string | undefined;
  showNewBadge?: boolean;
  unavailable?: boolean;
  notice?: string | undefined;
  /** What the instance's usage readings say about this model; picking it stays possible. */
  usageBadge?: ModelUsageBadge | null;
  jumpLabel?: string | null;
  /** The widest shortcut in the list, so rows without one keep the same trailing width. */
  jumpLabelReserve?: string | null;
  /** The list shows every usage badge as its icon alone when one full label does not fit. */
  compactUsageBadge?: boolean;
  disabledReason?: string | null;
  onToggleFavorite: (instanceId: ProviderInstanceId, slug: string) => void;
}) {
  const gt = useGT();
  const model = {
    slug: props.slug,
    name: props.name,
    subProvider: props.subProvider,
  };

  const row = (
    <ComboboxItem
      hideIndicator
      selectedFill={false}
      index={props.index}
      value={modelPickerModelKey(props.instanceId, props.slug)}
      disabled={Boolean(props.disabledReason)}
      className={cn(
        "group relative w-full !min-w-0 max-w-full cursor-pointer",
        props.disabledReason &&
          "data-disabled:pointer-events-auto data-disabled:cursor-not-allowed",
      )}
    >
      {/* The logo names the provider; only a sub-provider needs a second line. */}
      <ProviderInstanceIcon
        driverKind={props.driverKind}
        displayName={props.providerDisplayName}
        accentColor={props.providerAccentColor}
        badgeIcon={props.providerBadgeIcon}
        acpRegistryAgentId={props.acpRegistryAgentId}
        acpRegistryIconUrl={props.acpRegistryIconUrl}
        showBadge={props.showInstanceBadge}
        badgeText={props.providerBadgeText}
        className="h-4"
        size="compact"
        iconClassName="size-4"
        indicatorBackground="var(--popover)"
      />
      <div className="min-w-0 flex-1 text-left">
        <div className="flex min-w-0 items-center gap-2">
          <div
            // With a usage badge at the right edge the name keeps one line, cut off with a
            // hover title; without one it wraps to two lines as upstream lays out the row.
            className={cn(
              "min-w-0 text-sm font-normal leading-snug",
              props.usageBadge ? "truncate" : "line-clamp-2 wrap-break-word",
            )}
            data-model-name
            // Names the row in full on hover only when it is cut off.
            onPointerEnter={(event) => {
              const name = event.currentTarget;
              name.title =
                name.scrollHeight > name.clientHeight || name.scrollWidth > name.clientWidth
                  ? getDisplayModelName(model)
                  : "";
            }}
          >
            {getDisplayModelName(model)}
            {/* The logo is decorative, so name the provider for screen readers. */}
            <span className="sr-only">
              , {props.providerDisplayName}
              {props.subProvider && !props.showSubProvider ? `, ${props.subProvider}` : null}
            </span>
          </div>
          {props.isSelected ? <CheckIcon className="size-3.5 shrink-0" aria-hidden="true" /> : null}
          {props.showNewBadge ? (
            <span
              className="shrink-0 rounded border border-update/35 bg-update/15 px-0.5 py-px text-3xs font-bold uppercase leading-none tracking-wide text-update-foreground"
              aria-label={gt`New model`}
            >
              {gt({ context: "badge on a newly added model" })`New`}
            </span>
          ) : null}
        </div>
        {props.showSubProvider && props.subProvider ? (
          <div dir="auto" className="truncate text-xs leading-snug text-muted-foreground/70">
            {props.subProvider}
          </div>
        ) : null}
        {props.notice ? (
          <div
            className="mt-1 text-xs font-normal leading-snug text-muted-foreground wrap-break-word"
            dir={textDirection(props.notice)}
          >
            {props.notice}
          </div>
        ) : null}
      </div>
      <div
        className="flex min-w-6 flex-1 justify-end"
        data-model-usage-slot={props.usageBadge && !props.unavailable ? "usage" : undefined}
      >
        {props.unavailable ? (
          <Badge variant="outline" size="sm" className="min-w-0">
            <span className="truncate">
              <T context="badge on a model that cannot be selected">Unavailable</T>
            </span>
          </Badge>
        ) : props.usageBadge ? (
          <Badge
            variant={props.usageBadge.tone === "limited" ? "warning" : "outline"}
            size="sm"
            className="min-w-0"
            title={props.usageBadge.label}
          >
            {props.usageBadge.tone === "limited" ? (
              <CircleAlertIcon aria-hidden />
            ) : (
              <CircleHelpIcon aria-hidden />
            )}
            <span className={props.compactUsageBadge ? "sr-only" : "truncate"}>
              {props.usageBadge.label}
            </span>
          </Badge>
        ) : null}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <SharedTooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              onClick={(event) => {
                event.stopPropagation();
                props.onToggleFavorite(props.instanceId, props.slug);
              }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") event.stopPropagation();
              }}
              disabled={Boolean(props.disabledReason)}
              aria-label={props.isFavorite ? gt`Remove from favorites` : gt`Add to favorites`}
            >
              <StarIcon
                className={cn(
                  "size-3.5 sm:size-3",
                  props.isFavorite && "fill-current text-warning",
                  (!props.isFavorite || props.favoriteStarOnHover) &&
                    "opacity-0 group-hover:opacity-100 group-data-highlighted:opacity-100 in-focus-visible:opacity-100 pointer-coarse:opacity-100",
                )}
              />
            </Button>
          }
          label={props.isFavorite ? gt`Remove from favorites` : gt`Add to favorites`}
          align="center"
        />
        {props.jumpLabelReserve ? (
          // Every row reserves the widest shortcut, so badges share one right edge.
          <span className="grid justify-items-end">
            <Kbd className="invisible col-start-1 row-start-1" aria-hidden="true">
              {props.jumpLabelReserve}
            </Kbd>
            {props.jumpLabel ? (
              <Kbd className="col-start-1 row-start-1">{props.jumpLabel}</Kbd>
            ) : null}
          </span>
        ) : props.jumpLabel ? (
          <Kbd>{props.jumpLabel}</Kbd>
        ) : null}
      </div>
    </ComboboxItem>
  );

  if (!props.disabledReason) {
    return row;
  }

  return (
    <SharedTooltipTrigger
      render={row}
      label={props.disabledReason}
      side="left"
      align="center"
      disabled={false}
    />
  );
});
