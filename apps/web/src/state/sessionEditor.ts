import { createSessionEditorCommands } from "@t3tools/client-runtime/state/sessionEditor";
import { connectionAtomRuntime } from "../connection/runtime";
export const {
  sessionEditorRead,
  sessionEditorReadEntry,
  sessionEditorApply,
  sessionEditorPutBack,
  sessionEditorArmApply,
  sessionEditorDisarmApply,
  sessionEditorGetPendingApply,
  memoryList,
  memoryRead,
  memorySave,
  memoryDelete,
  memoryRestore,
  messagesList,
} = createSessionEditorCommands(connectionAtomRuntime);
