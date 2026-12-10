import { WS_METHODS } from "@t3tools/contracts";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const sessionEditorRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:session-editor:read",
  tag: WS_METHODS.sessionEditorRead,
});

export const sessionEditorReadEntry = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:session-editor:read-entry",
  tag: WS_METHODS.sessionEditorReadEntry,
});

export const sessionEditorApply = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:session-editor:apply",
  tag: WS_METHODS.sessionEditorApply,
});

export const sessionEditorPutBack = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:session-editor:put-back",
  tag: WS_METHODS.sessionEditorPutBack,
});
