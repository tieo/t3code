import { createFileRoute } from "@tanstack/react-router";

import { activateSessionEditorLink } from "../state/sessionEditorMode";

// _chat owns ChatView; omitting component avoids fetching an empty code-split chunk on entry.
export const Route = createFileRoute("/_chat/$environmentId/$threadId")({
  onEnter: activateSessionEditorLink,
  onStay: activateSessionEditorLink,
});
