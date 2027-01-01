import { useGT } from "gt-react";
import { PencilLineIcon } from "lucide-react";

import { sessionEditorModeKey, useSessionEditorMode } from "../../state/sessionEditorMode";
import { Toggle } from "../ui/toggle";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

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
        <Toggle
          className="shrink-0 [-webkit-app-region:no-drag]"
          variant="ghost"
          size="sm"
          aria-label={gt`Edit session`}
          pressed={active}
          onPressedChange={() => toggle(key)}
        >
          <PencilLineIcon className="size-4" aria-hidden />
        </Toggle>
      }
      label={gt`Edit session`}
      side="bottom"
    />
  );
}
