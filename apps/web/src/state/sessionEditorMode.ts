import { create } from "zustand";

interface SessionEditorModeStore {
  /** The thread (environment and thread id) whose view is the editor; at most one at a time. */
  readonly activeKey: string | null;
  readonly toggle: (key: string) => void;
  readonly exit: () => void;
}

export const useSessionEditorMode = create<SessionEditorModeStore>((set) => ({
  activeKey: null,
  toggle: (key) => set((state) => ({ activeKey: state.activeKey === key ? null : key })),
  exit: () => set({ activeKey: null }),
}));

export const sessionEditorModeKey = (environmentId: string, threadId: string) =>
  `${environmentId}:${threadId}`;

export function activateSessionEditorLink({
  params,
  search,
}: {
  readonly params: { environmentId: string; threadId: string };
  readonly search: Record<string, unknown>;
}) {
  const { environmentId, threadId } = params;
  if (search.edit === 1 || search.edit === true || search.edit === threadId) {
    useSessionEditorMode.setState({ activeKey: sessionEditorModeKey(environmentId, threadId) });
  }
}
