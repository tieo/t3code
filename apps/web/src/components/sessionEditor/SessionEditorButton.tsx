import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { PencilLineIcon } from "lucide-react";

import { sessionEditorModeKey, useSessionEditorMode } from "../../state/sessionEditorMode";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Switches the thread view between chatting and editing the transcript. */
export function SessionEditorButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const key = sessionEditorModeKey(props.environmentId, props.threadId);
  const active = useSessionEditorMode((state) => state.activeKey === key);
  const toggle = useSessionEditorMode((state) => state.toggle);
  return (
    <SharedTooltipTrigger
      render={
        <Button
          variant={active ? "secondary" : "ghost"}
          size="icon-sm"
          aria-label={gt`Edit`}
          aria-pressed={active}
          onClick={() => toggle(key)}
        />
      }
      label={gt`Edit`}
    >
      <PencilLineIcon aria-hidden />
    </SharedTooltipTrigger>
  );
}
