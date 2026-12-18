import { useGT } from "gt-react";
import { ArrowRightIcon, TriangleAlertIcon } from "lucide-react";
import { Input } from "./ui/input";
import { Button } from "./ui/button";
import { Spinner } from "./ui/spinner";

export function ForwardPairingForm({
  label,
  viaLabel,
  code,
  setCode,
  connecting,
  refused,
  onConnect,
}: {
  readonly label: string;
  readonly viaLabel: string;
  readonly code: string;
  readonly setCode: (code: string) => void;
  readonly connecting: boolean;
  readonly refused: boolean;
  readonly onConnect: (code: string) => void;
}) {
  const gt = useGT();
  const trimmed = code.trim();
  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!connecting && trimmed !== "") onConnect(trimmed);
      }}
    >
      {refused ? (
        <span className="inline-flex items-center gap-1 text-warning">
          <TriangleAlertIcon className="size-3" />
          {gt`${{ label }} did not take that code`}
        </span>
      ) : null}
      <Input
        size="sm"
        className="w-48"
        autoFocus
        aria-label={gt`Pairing code from ${{ label }}`}
        placeholder={gt`Pairing code from ${{ label }}`}
        value={code}
        disabled={connecting}
        onChange={(event) => setCode(event.target.value)}
      />
      <Button
        size="xs"
        type="submit"
        disabled={connecting || trimmed === ""}
        title={gt`Connect to ${{ label }} through ${{ via: viaLabel }} with this code`}
      >
        {connecting ? <Spinner size="xs" /> : <ArrowRightIcon className="size-3" />}
        {gt({ context: "verb, connect to a machine" })`Connect`}
      </Button>
    </form>
  );
}
