import { useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react";
import { CircleHelpIcon, InboxIcon, MailCheckIcon, MailIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { peerLinkEnvironment } from "~/state/peerLinks";
import { useVisibleThreadShells } from "~/state/entities";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "../ui/combobox";
import { Checkbox } from "../ui/checkbox";
import { Switch } from "../ui/switch";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { runsUnattended } from "@t3tools/contracts/providerPolicy";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PeerLinkInboundState } from "@t3tools/contracts/peerLinkOutbox";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";

const SET_INBOUND_COMMAND_LABEL = "set inbound messages";
const PICKER_LIMIT = 200;

interface ThreadCandidate {
  readonly value: string;
  readonly label: string;
}

/**
 * Whether the machine `link` reaches may put messages into threads on `environmentId`, and which.
 * The switch and its threads are the link's; what is shown beside them is only what the server read.
 */
export function LinkInboundControl({
  environmentId,
  link,
}: {
  readonly environmentId: EnvironmentId;
  readonly link: PeerLinkSummary;
}) {
  const gt = useGT();
  const messages = useMessages();
  const nowMs = Date.parse(useNowMinute());
  const query = useEnvironmentQuery(peerLinkEnvironment.inbound({ environmentId, input: {} }));
  const canSet = useAtomValue(peerLinkEnvironment.setInbound.permissionAtom(environmentId));
  const setInbound = useAtomCommand(peerLinkEnvironment.setInbound, {
    label: SET_INBOUND_COMMAND_LABEL,
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const state: PeerLinkInboundState | null =
    query.data?.links.find((candidate) => candidate.environmentId === link.environmentId) ?? null;

  const confirmed = (state?.threads ?? [])
    .filter(
      (thread) =>
        thread.runtimeMode !== null &&
        runsUnattended(thread.runtimeMode) &&
        !thread.needsFullAccessConfirmation,
    )
    .map((thread) => thread.threadId);

  const save = async (
    enabled: boolean,
    threadIds: ReadonlyArray<string>,
    fullAccessThreadIds: ReadonlyArray<string> = confirmed,
  ) => {
    setBusy(true);
    const result = await setInbound({
      environmentId,
      input: {
        environmentId: link.environmentId,
        enabled,
        threadIds: threadIds as never,
        fullAccessThreadIds: fullAccessThreadIds as never,
      },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setRefusal(null);
    } else if (!isAtomCommandInterrupted(result)) {
      setRefusal(
        squashAtomCommandFailure(result) instanceof Error
          ? (squashAtomCommandFailure(result) as Error).message
          : String(squashAtomCommandFailure(result)),
      );
    }
  };

  const chosen = state?.threads ?? [];
  const unknown = state === null;
  const lastDelivery =
    state?.lastDeliveryAt == null
      ? null
      : formatRelativeTimeLabel(state.lastDeliveryAt, messages, nowMs);

  return (
    <div className="mt-4 max-w-2xl space-y-2.5 rounded-lg border border-border/70 p-3">
      <div className="flex items-center justify-between gap-3">
        <h4 className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
          <MailIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate">{gt`Messages from ${{ label: link.label }}`}</span>
        </h4>
        <Switch
          aria-label={gt`Take messages from ${{ label: link.label }}`}
          checked={state?.enabled ?? false}
          disabled={unknown || !canSet || busy}
          onCheckedChange={(checked) =>
            void save(
              checked,
              chosen.map((thread) => thread.threadId),
            )
          }
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <Stat
          icon={<InboxIcon className="size-3.5" aria-hidden />}
          label={gt`Messages waiting at ${{ label: link.label }}`}
          value={state?.queued ?? null}
          unknownLabel={gt`Not known until ${{ label: link.label }} answers`}
        />
        <Stat
          icon={<MailCheckIcon className="size-3.5" aria-hidden />}
          label={
            lastDelivery === null
              ? gt`Delivered in the last day`
              : gt`Delivered in the last day, the latest ${{ when: lastDelivery }}`
          }
          value={state === null ? null : state.deliveredLastDay}
          unknownLabel={gt`Could not be read`}
        />
        <span className="tabular-nums">
          {state === null ? null : gt`At most ${{ count: state.dailyLimit }} a day`}
        </span>
      </div>
      <p className="truncate font-mono text-2xs text-muted-foreground">
        {gt`Environment id ${{ id: link.environmentId }}`}
      </p>
      <div className="flex flex-wrap items-center gap-1.5">
        {chosen.map((thread) => (
          <span
            key={thread.threadId}
            className="inline-flex h-6 max-w-56 items-center gap-1 rounded-md bg-muted pr-1 pl-2 text-xs text-foreground"
          >
            <span className="truncate">{thread.title ?? thread.threadId}</span>
            <button
              type="button"
              aria-label={gt`Stop taking messages in ${{ title: thread.title ?? thread.threadId }}`}
              disabled={!canSet || busy}
              className="inline-flex size-4 items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50"
              onClick={() =>
                void save(
                  state?.enabled ?? false,
                  chosen.filter((other) => other !== thread).map((other) => other.threadId),
                )
              }
            >
              <XIcon className="size-3" aria-hidden />
            </button>
          </span>
        ))}
        {canSet && !unknown ? (
          <AddThread
            environmentId={environmentId}
            chosen={chosen.map((thread) => thread.threadId)}
            disabled={busy}
            onAdd={(threadId) =>
              void save(state.enabled, [...chosen.map((thread) => thread.threadId), threadId])
            }
          />
        ) : null}
      </div>
      {chosen
        .filter((thread) => thread.needsFullAccessConfirmation)
        .map((thread) => (
          <label key={thread.threadId} className="flex items-start gap-2 text-xs text-foreground">
            <Checkbox
              checked={false}
              disabled={!canSet || busy}
              onCheckedChange={() =>
                void save(
                  state?.enabled ?? false,
                  chosen.map((other) => other.threadId),
                  [...confirmed, thread.threadId],
                )
              }
            />
            <span>
              {gt`Messages from the other machine reach ${{ title: thread.title ?? thread.threadId }}, which can act without asking you`}
            </span>
          </label>
        ))}
      {refusal !== null ? (
        <p role="alert" className="text-xs text-destructive-foreground">
          {refusal}
        </p>
      ) : null}
    </div>
  );
}

function Stat({
  icon,
  label,
  value,
  unknownLabel,
}: {
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly value: number | null;
  readonly unknownLabel: string;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            className="inline-flex items-center gap-1 tabular-nums"
            aria-label={value === null ? unknownLabel : `${label}: ${value}`}
          />
        }
      >
        {value === null ? <CircleHelpIcon className="size-3.5" aria-hidden /> : icon}
        {value === null ? null : value}
      </TooltipTrigger>
      <TooltipPopup>{value === null ? unknownLabel : label}</TooltipPopup>
    </Tooltip>
  );
}

function AddThread({
  environmentId,
  chosen,
  disabled,
  onAdd,
}: {
  readonly environmentId: EnvironmentId;
  readonly chosen: ReadonlyArray<string>;
  readonly disabled: boolean;
  readonly onAdd: (threadId: string) => void;
}) {
  const gt = useGT();
  const shells = useVisibleThreadShells();
  const filter = useComboboxFilter();
  const candidates = shells
    .filter(
      (shell) =>
        shell.environmentId === environmentId &&
        shell.archivedAt === null &&
        !chosen.includes(shell.id),
    )
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, PICKER_LIMIT)
    .map((shell) => ({ value: shell.id as string, label: shell.title }));
  return (
    <Combobox<ThreadCandidate>
      items={candidates}
      filter={filter.contains}
      onValueChange={(item) => {
        if (item !== null) onAdd(item.value);
      }}
      value={null}
    >
      <ComboboxTrigger
        disabled={disabled}
        render={
          <button
            type="button"
            aria-label={gt`Choose a thread that takes messages`}
            className="inline-flex h-6 items-center gap-1 rounded-md border border-dashed border-border px-2 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50"
          />
        }
      >
        <PlusIcon className="size-3" aria-hidden />
        {gt`Thread`}
      </ComboboxTrigger>
      <ComboboxPopup align="start">
        <ComboboxSearchInput aria-label={gt`Search threads`} placeholder={gt`Search threads...`} />
        <ComboboxEmpty>{gt`No matching threads.`}</ComboboxEmpty>
        <ComboboxList>
          {(item: ThreadCandidate) => (
            <ComboboxItem key={item.value} hideIndicator value={item}>
              <span className="min-w-0 flex-1 truncate text-sm">{item.label}</span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}
