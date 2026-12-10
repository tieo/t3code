import { WS_METHODS } from "@t3tools/contracts";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";

export const memoryList = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "session-editor:memory:list",
  tag: WS_METHODS.sessionEditorMemoryList,
});
export const memoryRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "session-editor:memory:read",
  tag: WS_METHODS.sessionEditorMemoryRead,
});
export const memorySave = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "session-editor:memory:save",
  tag: WS_METHODS.sessionEditorMemorySave,
});
export const memoryDelete = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "session-editor:memory:delete",
  tag: WS_METHODS.sessionEditorMemoryDelete,
});
export const memoryRestore = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "session-editor:memory:restore",
  tag: WS_METHODS.sessionEditorMemoryRestore,
});
export const messagesList = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "session-editor:messages:list",
  tag: WS_METHODS.sessionEditorMessagesList,
});
