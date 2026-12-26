import { useNavigate } from "@tanstack/react-router";
import { ServerIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { cn } from "~/lib/utils";
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import type { EnvironmentSpeechHost, EnvironmentSpeechStatus } from "@t3tools/contracts/speech";

const THIS_MACHINE = "this-machine";

type SupportedStatus = Extract<EnvironmentSpeechStatus, { supported: true }>;

/** Where recordings sent to this environment are transcribed: here, or on a linked environment. */
export function SpeechHostRow({
  status,
  disabled,
  onSelect,
}: {
  status: SupportedStatus;
  disabled: boolean;
  /** The linked environment's id, or null for this machine. */
  onSelect: (environmentId: string | null) => void;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const hosts = status.hosts ?? [];
  const host = status.host;
  if (hosts.length === 0 && !host) return null;
  const hostLabel = (entry: EnvironmentSpeechHost) => entry.label ?? entry.environmentId;
  return (
    <SettingsRow
      {...setting("speech-host")}
      title={
        <span className="flex flex-wrap items-center gap-2">
          <T>Runs on</T>
          {host ? <HostStateChip host={host} /> : null}
        </span>
      }
      description={host?.recent ? <RecentRecordings host={host} /> : undefined}
      control={
        <Select
          value={host?.environmentId ?? THIS_MACHINE}
          disabled={disabled}
          onValueChange={(value) => {
            if (value) onSelect(value === THIS_MACHINE ? null : value);
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Transcription runs on`} className="max-w-72">
            <SelectValue>
              <span className="flex min-w-0 items-center gap-2">
                <ServerIcon aria-hidden className="size-4" />
                <span className="truncate">{host ? hostLabel(host) : gt`This machine`}</span>
                {host ? <HostMeta host={host} hardwareOnly /> : null}
              </span>
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value={THIS_MACHINE}>
              <span className="flex items-center gap-2">
                <ServerIcon aria-hidden className="size-4" />
                <T>This machine</T>
              </span>
            </SelectItem>
            {hosts.length > 0 ? (
              <SelectGroup>
                <SelectGroupLabel>
                  <T>Linked environments</T>
                </SelectGroupLabel>
                {hosts.map((entry) => (
                  <SelectItem
                    key={entry.environmentId}
                    value={entry.environmentId}
                    disabled={entry.state === "needs-access" || entry.state === "unreachable"}
                  >
                    <span className="flex w-full items-center gap-2">
                      <ServerIcon aria-hidden className="size-4" />
                      <span className="truncate">{hostLabel(entry)}</span>
                      <HostMeta host={entry} />
                    </span>
                  </SelectItem>
                ))}
              </SelectGroup>
            ) : null}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/** Beside the chosen host only its hardware shows: the chip above already names its state. */
function HostMeta({
  host,
  hardwareOnly = false,
}: {
  host: EnvironmentSpeechHost;
  hardwareOnly?: boolean;
}) {
  const gt = useGT();
  const meta =
    hardwareOnly && (host.state === "needs-access" || host.state === "unreachable")
      ? null
      : host.state === "needs-access"
        ? gt`Needs access`
        : host.state === "unreachable"
          ? gt`Not answering`
          : host.accelerated === undefined
            ? null
            : host.accelerated
              ? gt({ context: "speech hardware" })`GPU`
              : gt({ context: "speech hardware" })`CPU`;
  return meta ? <span className="ms-auto text-muted-foreground">{meta}</span> : null;
}

/** The chosen host's state; a click opens the link in Connections. */
function HostStateChip({ host }: { host: EnvironmentSpeechHost }) {
  const gt = useGT();
  const navigate = useNavigate();
  const label = host.label ?? host.environmentId;
  const tone =
    host.state === "remote"
      ? "bg-success"
      : host.state === "unreachable"
        ? "bg-destructive"
        : "bg-warning";
  const text =
    host.state === "remote"
      ? host.accelerated
        ? gt`Running on ${{ label }} GPU`
        : gt`Running on ${{ label }}`
      : host.state === "fallback"
        ? gt`Last recording: this machine`
        : host.state === "unreachable"
          ? gt`${{ label }} not answering · using this machine`
          : gt`Needs access`;
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          className="inline-flex h-5 items-center gap-1.5 rounded-full border px-2 font-medium text-xs"
          onClick={() => void navigate({ to: "/settings/connections" })}
        />
      }
      label={gt`Open ${{ label }} in Connections`}
    >
      <span aria-hidden className={cn("size-1.5 rounded-full", tone)} />
      {text}
    </SharedTooltipTrigger>
  );
}

/** Where the last recordings finished, oldest first. */
function RecentRecordings({ host }: { host: EnvironmentSpeechHost }) {
  const gt = useGT();
  const label = host.label ?? host.environmentId;
  const recent = host.recent ?? [];
  return (
    <span
      className="mt-2 flex items-end gap-0.5"
      role="img"
      aria-label={gt`Last recordings: ${{ remote: recent.filter((where) => where === "remote").length }} on ${{ label }}, ${{ local: recent.filter((where) => where === "local").length }} on this machine`}
    >
      {recent.map((where, index) => (
        <span
          // oxlint-disable-next-line react/no-array-index-key -- a recording has no identity beyond its place in the run
          key={index}
          className={cn("h-3 w-2 rounded-sm", where === "remote" ? "bg-success" : "bg-warning")}
        />
      ))}
    </span>
  );
}
