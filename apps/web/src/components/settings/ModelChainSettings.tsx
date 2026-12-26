import {
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { providerInstanceInitials } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  chainEntryServedBy,
  dedupeModelChain,
  sameModelChainEntry,
} from "@t3tools/shared/modelChain";
import { GripVerticalIcon, XIcon } from "lucide-react";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";
import type { ModelEsque } from "../chat/providerIconUtils";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelChainEntry } from "@t3tools/contracts/settings";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";

const entryKey = (entry: ModelChainEntry) =>
  [entry.driver, entry.model, entry.seatGroup ?? "", entry.instanceId ?? ""].join("\u0000");

/** The entry's model as its seats list it, falling back to the stored slug. */
function chainEntryModel(entry: ModelChainEntry, seats: ReadonlyArray<ProviderInstanceEntry>) {
  return seats
    .filter((seat) => seat.driverKind === entry.driver)
    .flatMap((seat) => seat.models)
    .find(
      (candidate) => candidate.slug === entry.model || candidate.aliases?.includes(entry.model),
    );
}

/** How much of the most used window metering `model` a seat has spent, or null without readings. */
function seatUsedPercent(seat: ProviderInstanceEntry, model: string): number | null {
  const limits = seat.snapshot.usageLimits;
  if (limits === undefined || limits.unavailable !== undefined) return null;
  const meters = (window: ServerProviderUsageWindow) =>
    (window.modelIds === undefined ||
      window.modelIds.length === 0 ||
      window.modelIds.includes(model)) &&
    (window.providerIds === undefined || window.providerIds.includes(model.split("/")[0] ?? ""));
  const windows = limits.windows.filter(meters);
  if (windows.length === 0) return null;
  return Math.min(100, Math.max(...windows.map((window) => window.usedPercent)));
}

/** The chain of models: drag to reorder, remove, and add one from the picker. */
export function ModelChainList(props: {
  readonly chain: ReadonlyArray<ModelChainEntry>;
  readonly entries: ReadonlyArray<ProviderInstanceEntry>;
  readonly environmentId: EnvironmentId | null;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly getModelDisabledReason: (instanceId: ProviderInstanceId, model: string) => string | null;
  /** A seat's group: a limited thread only moves to seats of its own group. */
  readonly groupOf: (instanceId: ProviderInstanceId) => string | undefined;
  readonly onChange: (chain: ReadonlyArray<ModelChainEntry>) => void;
  readonly onOpenSeat: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const keys = props.chain.map(entryKey);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const handleDragEnd = (event: DragEndEvent) => {
    if (event.over === null || event.active.id === event.over.id) return;
    props.onChange(
      arrayMove(
        [...props.chain],
        keys.indexOf(String(event.active.id)),
        keys.indexOf(String(event.over.id)),
      ),
    );
  };
  const addable = props.entries.find((entry) => entry.enabled && entry.models.length > 0);
  const nameOf = (key: string | number) => {
    const entry = props.chain.find((candidate) => entryKey(candidate) === String(key));
    return entry === undefined
      ? String(key)
      : (chainEntryModel(entry, props.entries)?.name ?? entry.model);
  };

  return (
    <div className="@container/model-chain pb-2">
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis, restrictToParentElement]}
        accessibility={{
          announcements: {
            onDragStart: ({ active }) => gt`Picked up ${{ item: nameOf(active.id) }}.`,
            onDragOver: () => undefined,
            onDragMove: () => undefined,
            onDragEnd: ({ active, over }) =>
              over === null || over.id === active.id
                ? gt`Put ${{ item: nameOf(active.id) }} back.`
                : gt`Dropped ${{ item: nameOf(active.id) }}.`,
            onDragCancel: ({ active }) => gt`Put ${{ item: nameOf(active.id) }} back.`,
          },
        }}
        onDragEnd={handleDragEnd}
      >
        <SortableContext items={keys} strategy={verticalListSortingStrategy}>
          <ol className="flex flex-col gap-1.5" aria-label={gt`Models, in order`}>
            {props.chain.map((entry, index) => (
              <ModelChainRow
                key={entryKey(entry)}
                entry={entry}
                rank={index + 1}
                seats={props.entries.filter((seat) =>
                  chainEntryServedBy(
                    entry,
                    { instanceId: seat.instanceId, driver: seat.driverKind },
                    props.groupOf(seat.instanceId),
                  ),
                )}
                onRemove={() =>
                  props.onChange(props.chain.filter((other) => !sameModelChainEntry(other, entry)))
                }
                onOpenSeat={props.onOpenSeat}
              />
            ))}
          </ol>
        </SortableContext>
      </DndContext>
      {addable ? (
        <div className="pt-2">
          <ProviderModelPicker
            environmentId={props.environmentId}
            activeInstanceId={addable.instanceId}
            model={addable.models[0]!.slug}
            selectedModels={props.chain.flatMap((entry) =>
              props.entries
                .filter((seat) =>
                  chainEntryServedBy(
                    entry,
                    { instanceId: seat.instanceId, driver: seat.driverKind },
                    props.groupOf(seat.instanceId),
                  ),
                )
                .map((seat) => ({ instanceId: seat.instanceId, model: entry.model })),
            )}
            lockedProvider={null}
            instanceEntries={props.entries}
            modelOptionsByInstance={props.modelOptionsByInstance}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            triggerLabel={gt`Add model`}
            getModelDisabledReason={props.getModelDisabledReason}
            onInstanceModelChange={(instanceId, model) => {
              const seat = props.entries.find((entry) => entry.instanceId === instanceId);
              if (seat === undefined) return;
              // The entry names the group, so a seat added to it later serves it too.
              const group = props.groupOf(instanceId);
              props.onChange(
                dedupeModelChain([
                  ...props.chain,
                  {
                    driver: seat.driverKind,
                    model,
                    ...(group === undefined ? {} : { seatGroup: group }),
                  },
                ]),
              );
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

function ModelChainRow(props: {
  readonly entry: ModelChainEntry;
  readonly rank: number;
  /** Seats that serve the entry: its pinned seat, or its driver's seats in its group. */
  readonly seats: ReadonlyArray<ProviderInstanceEntry>;
  readonly onRemove: () => void;
  readonly onOpenSeat: (instanceId: ProviderInstanceId) => void;
}) {
  const gt = useGT();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: entryKey(props.entry) });
  const model = chainEntryModel(props.entry, props.seats);
  const modelName = model?.name ?? props.entry.model;
  const providerName = PROVIDER_DISPLAY_NAMES[props.entry.driver] ?? props.entry.driver;
  const pinned = props.entry.instanceId === undefined ? undefined : props.seats[0];
  const seatName =
    pinned?.displayName ??
    (props.entry.seatGroup === undefined
      ? providerName
      : `${providerName} · ${props.entry.seatGroup}`);
  const usage = props.seats.map((seat) => ({
    seat,
    used: seatUsedPercent(seat, model?.slug ?? props.entry.model),
  }));
  const full = usage.length > 0 && usage.every(({ used }) => used !== null && used >= 100);

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn(
        // Narrow, the seats' meters go under the name so the name keeps its room.
        "grid grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1.5 rounded-lg border border-input bg-card px-2.5 py-2 @lg/model-chain:grid-cols-[auto_auto_minmax(0,1fr)_auto_auto]",
        full && "border-warning/40 bg-warning/8",
        isDragging && "relative z-10 shadow-md",
      )}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={gt`Drag to reorder`}
        className="flex size-6 cursor-grab touch-none items-center justify-center rounded text-muted-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
      >
        <GripVerticalIcon className="size-3.5" />
      </button>
      <span className="flex size-5.5 items-center justify-center rounded-md bg-muted text-xs tabular-nums text-muted-foreground">
        {props.rank}
      </span>
      <span className="flex min-w-0 items-center gap-2">
        <ProviderInstanceIcon
          driverKind={props.entry.driver}
          displayName={providerName}
          nameTooltip={false}
          className="size-4"
          iconClassName="size-4"
        />
        <span className="flex min-w-0 flex-col">
          <span className="truncate text-sm font-medium text-foreground">{modelName}</span>
          <span className="truncate text-xs text-muted-foreground">{seatName}</span>
        </span>
      </span>
      <span className="col-start-3 row-start-2 flex flex-wrap items-center gap-1 @lg/model-chain:col-start-4 @lg/model-chain:row-start-1">
        {usage.map(({ seat, used }) => (
          <SharedTooltipTrigger
            key={seat.instanceId}
            render={
              <button
                type="button"
                onClick={() => props.onOpenSeat(seat.instanceId)}
                className="flex w-11 flex-col items-stretch gap-0.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
            label={used === null ? seat.displayName : `${seat.displayName} · ${Math.round(used)} %`}
          >
            <span
              role="meter"
              aria-label={seat.displayName}
              aria-valuemin={0}
              aria-valuemax={100}
              {...(used === null ? {} : { "aria-valuenow": Math.round(used) })}
              className={cn(
                "h-1.5 overflow-hidden rounded-full",
                // Without readings the meter shows as an outline, never as an empty bar.
                used === null ? "border border-dashed border-muted-foreground/40" : "bg-muted",
              )}
            >
              {used === null ? null : (
                <span
                  className={cn(
                    "block h-full",
                    used >= 100 ? "bg-destructive" : used >= 85 ? "bg-warning" : "bg-success",
                  )}
                  style={{ width: `${used}%` }}
                />
              )}
            </span>
            <span className="text-center text-3xs text-muted-foreground">
              {providerInstanceInitials(seat.displayName)}
            </span>
          </SharedTooltipTrigger>
        ))}
      </span>
      <span className="col-start-4 row-start-1 flex @lg/model-chain:col-start-5">
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Remove from the list`}
              onClick={props.onRemove}
            />
          }
          label={gt`Remove from the list`}
        >
          <XIcon className="size-3.5" />
        </SharedTooltipTrigger>
      </span>
    </li>
  );
}
