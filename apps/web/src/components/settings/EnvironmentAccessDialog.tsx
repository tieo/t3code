import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  AuthStandardClientScopes,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { KeyRoundIcon, ShieldCheckIcon, ShieldIcon, TriangleAlertIcon } from "lucide-react";
import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { useRepairEnvironmentAccess } from "~/state/accessRepair";
import { useMissingStandardScopes } from "~/state/session";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";

const THREAD_SCOPES: ReadonlyArray<AuthEnvironmentScope> = [
  AuthOrchestrationReadScope,
  AuthOrchestrationOperateScope,
];

/**
 * What this client's session on an environment holds of a standard client's permissions: one
 * cell per permission, and the missing ones by name. `need` marks the one an action waits on.
 */
export function AccessGauge({
  missing,
  need,
}: {
  readonly missing: ReadonlyArray<AuthEnvironmentScope>;
  readonly need?: AuthEnvironmentScope;
}) {
  const gt = useGT();
  const held = AuthStandardClientScopes.length - missing.length;
  const threadsOnly = AuthStandardClientScopes.every(
    (scope) => missing.includes(scope) || THREAD_SCOPES.includes(scope),
  );
  const full = missing.length === 0;
  return (
    <div className="space-y-2" data-testid="access-gauge">
      <div className="flex items-center gap-2 text-xs">
        <span
          className={cn(
            "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5",
            full ? "border-success/40 text-success" : "border-warning/40 text-warning",
          )}
        >
          {full ? <ShieldCheckIcon className="size-3" /> : <ShieldIcon className="size-3" />}
          {full ? gt`Full access` : threadsOnly ? gt`Threads only` : gt`Limited access`}
        </span>
        <span className="ms-auto text-muted-foreground tabular-nums">
          {held} / {AuthStandardClientScopes.length}
        </span>
      </div>
      <div className="grid grid-cols-16 gap-0.5" aria-hidden>
        {AuthStandardClientScopes.map((scope) => (
          <span
            key={scope}
            className={cn(
              "h-1.5 rounded-xs",
              missing.includes(scope) ? "bg-foreground/12" : "bg-success",
            )}
          />
        ))}
      </div>
      {full ? null : (
        <ul className="flex flex-wrap gap-1" aria-label={gt`Missing permissions`}>
          {missing.map((scope) => (
            <li
              key={scope}
              className={cn(
                "rounded-md border px-1.5 py-0.5 font-mono text-2xs",
                scope === need
                  ? "border-warning/50 bg-warning/15 text-warning-foreground"
                  : "border-warning/25 bg-warning/5 text-warning",
              )}
            >
              {scope}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

type Phase = "idle" | "pairing" | "needs_code" | "code_refused" | "failed";

/**
 * Widens this client's access to an environment it already lists by pairing that entry again.
 * The proof is a pairing code from the environment, as for a first pairing.
 */
export function EnvironmentAccessDialog({
  environmentId,
  label,
  need,
  open,
  onOpenChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly need?: AuthEnvironmentScope;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const missing = useMissingStandardScopes(environmentId);
  const repair = useRepairEnvironmentAccess();
  const [code, setCode] = useState("");
  const [phase, setPhase] = useState<Phase>("idle");
  const pairing = phase === "pairing";
  const trimmed = code.trim();

  const close = (next: boolean) => {
    if (pairing) return;
    if (!next) {
      setCode("");
      setPhase("idle");
    }
    onOpenChange(next);
  };

  const submit = async () => {
    setPhase("pairing");
    const outcome = await repair({
      environmentId,
      pairingCode: trimmed === "" ? null : trimmed,
      missing,
    });
    if (outcome.type !== "paired") {
      setPhase(outcome.type);
      return;
    }
    setPhase("idle");
    setCode("");
    onOpenChange(false);
    toastManager.add({ type: "success", title: gt`${{ environment: label }} paired again` });
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt`Get full access to ${{ environment: label }}`}</DialogTitle>
          <DialogDescription>
            {gt`Create a pairing code on ${{ environment: label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="environment-access-form"
            className="space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!pairing) void submit();
            }}
          >
            <AccessGauge missing={missing} {...(need === undefined ? {} : { need })} />
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-foreground">
                {gt`Pairing code from ${{ label }}`}
              </span>
              <Input
                autoFocus
                value={code}
                disabled={pairing}
                spellCheck={false}
                autoComplete="off"
                aria-invalid={phase === "code_refused" || phase === "needs_code"}
                onChange={(event) => {
                  setCode(event.target.value);
                  if (phase !== "idle") setPhase("idle");
                }}
              />
            </label>
            {phase === "code_refused" || phase === "needs_code" || phase === "failed" ? (
              <p role="alert" className="flex items-center gap-1.5 text-xs text-warning">
                <TriangleAlertIcon className="size-3.5 shrink-0" />
                {phase === "code_refused"
                  ? gt`${{ label }} did not take that code`
                  : phase === "needs_code"
                    ? gt`${{ environment: label }} needs a pairing code`
                    : gt`Could not pair ${{ environment: label }} again`}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="ghost" disabled={pairing} onClick={() => close(false)}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="environment-access-form" disabled={pairing}>
            {pairing ? <Spinner size="xs" /> : <KeyRoundIcon className="size-3.5" />}
            {pairing ? gt`Pairing…` : gt`Pair again`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/** The gap in a listed environment's access, as a badge that opens the way to close it. */
export function EnvironmentAccessBadge({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const gt = useGT();
  const missing = useMissingStandardScopes(environmentId);
  const [open, setOpen] = useState(false);
  if (missing.length === 0) return null;
  const threadsOnly = AuthStandardClientScopes.every(
    (scope) => missing.includes(scope) || THREAD_SCOPES.includes(scope),
  );
  return (
    <>
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-warning/40 px-1.5 py-0.5 text-xs text-warning outline-none hover:bg-warning/10 focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset"
          />
        }
        label={gt`Get full access to ${{ environment: label }}`}
      >
        <ShieldIcon className="size-3" />
        {threadsOnly ? gt`Threads only` : gt`Limited access`}
        <span className="tabular-nums">
          {AuthStandardClientScopes.length - missing.length} / {AuthStandardClientScopes.length}
        </span>
      </SharedTooltipTrigger>
      <EnvironmentAccessDialog
        environmentId={environmentId}
        label={label}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}

/** An environment whose access code outside the React tree (a notice) asks to widen. */
export const environmentAccessRequestAtom = Atom.make<{
  readonly environmentId: EnvironmentId;
  readonly label: string;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("web-environment-access-request"));

/** Opens the access dialog for `environmentAccessRequestAtom`, wherever the user is. */
export function EnvironmentAccessDialogHost() {
  const request = useAtomValue(environmentAccessRequestAtom);
  const setRequest = useAtomSet(environmentAccessRequestAtom);
  if (request === null) return null;
  return (
    <EnvironmentAccessDialog
      environmentId={request.environmentId}
      label={request.label}
      open
      onOpenChange={(open) => {
        if (!open) setRequest(null);
      }}
    />
  );
}
