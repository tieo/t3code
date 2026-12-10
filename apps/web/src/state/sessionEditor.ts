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

export const sessionEditorArmApply = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:session-editor:arm-apply",
  tag: WS_METHODS.sessionEditorArmApply,
});

export const sessionEditorDisarmApply = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:session-editor:disarm-apply",
  tag: WS_METHODS.sessionEditorDisarmApply,
});

export const sessionEditorGetPendingApply = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:session-editor:get-pending-apply",
  tag: WS_METHODS.sessionEditorGetPendingApply,
});
