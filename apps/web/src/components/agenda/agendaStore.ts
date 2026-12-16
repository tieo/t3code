import { create } from "zustand";
export const useAgenda = create<{
  open: boolean;
  scope: "all" | "project";
  opener: HTMLElement | null;
  digest: boolean;
  host: string | null;
  query: string | null;
}>(() => ({ open: false, scope: "project", opener: null, digest: false, host: null, query: null }));
export function closeAgenda() {
  const { opener } = useAgenda.getState();
  useAgenda.setState({ open: false, opener: null });
  opener?.focus({ preventScroll: true });
}

export function openAgenda(opener: HTMLElement | null = null) {
  useAgenda.setState({ open: true, opener, scope: "project", host: null, query: null });
}

export function toggleAgenda(opener: HTMLElement | null = null) {
  if (useAgenda.getState().open) return closeAgenda();
  openAgenda(opener);
}
