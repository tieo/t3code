import { useAtomValue } from "@effect/atom-react";
import { agendaScanProgress } from "@t3tools/client-runtime/state/agenda-answered";
import { useGT } from "gt-react";
import { XIcon } from "lucide-react";

import { serverEnvironment } from "~/state/server";
import { Button } from "../ui/button";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/** Runs a scan while mounted and shows how far it is, then how it ended. */
export function AgendaScan({
  environmentId,
  onClose,
}: {
  environmentId: EnvironmentId;
  onClose: () => void;
}) {
  const gt = useGT();
  const result = useAtomValue(
    serverEnvironment.agendaAssistantScanLive({ environmentId, input: {} }),
  );
  const scan = result._tag === "Success" ? agendaScanProgress(result.value) : null;
  const failedToStart = result._tag === "Failure";
  return (
    <div
      data-agenda-scan=""
      role="status"
      className="flex flex-col gap-1 border-b px-3 py-2 text-sm"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 flex-1 truncate">
          {failedToStart || scan?.state === "failed"
            ? gt`The scan failed`
            : scan?.state === "done"
              ? gt`Scan finished`
              : gt`Scanning sessions`}
        </span>
        <Button size="icon-xs" variant="ghost" aria-label={gt`Close`} onClick={onClose}>
          <XIcon />
        </Button>
      </div>
      {scan && !failedToStart ? (
        <>
          <progress
            className="h-1 w-full"
            aria-label={gt`Scan progress`}
            {...(scan.fraction === null ? {} : { value: scan.fraction, max: 1 })}
          />
          <p className="text-xs text-muted-foreground tabular-nums">
            {gt`${{ read: scan.read }} of ${{ passes: scan.passes }} read, ${{ failed: scan.failed }} failed, ${{ changed: scan.changed }} changed`}
          </p>
          {scan.reason ? (
            <p className="text-xs text-destructive-foreground">{scan.reason}</p>
          ) : null}
        </>
      ) : failedToStart ? null : (
        <progress className="h-1 w-full" aria-label={gt`Scan progress`} />
      )}
    </div>
  );
}
