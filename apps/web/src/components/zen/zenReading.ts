import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { ClientInfoItem } from "@t3tools/client-runtime/state/info-items";
import type { ZenCursor } from "@t3tools/client-runtime/state/zen-overview";
import {
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";

interface Draft {
  option?: string | undefined;
  reply?: string;
  status?: undefined | "sending" | "failed" | "unknown" | "sent";
}
interface Reading {
  cursor: ZenCursor;
  drafts: Record<string, Draft>;
  query: string;
  group: string;
  receipts: ClientInfoItem[];
  positions: Record<string, number>;
}

export const useReading = create<Reading>()(
  persist<Reading>(
    () => ({
      cursor: { key: null, later: [] },
      drafts: {},
      query: "",
      group: "",
      positions: {},
      receipts: [],
    }),
    {
      name: "t3code:zen-reading",
      storage: createJSONStorage(() => sessionStorage),
      merge: (saved, initial) => {
        const data = (saved ?? {}) as Partial<Reading>;
        return {
          ...initial,
          ...data,
          drafts: Object.fromEntries(
            Object.entries(data.drafts ?? {}).map(([key, draft]) => [
              key,
              draft.status === "sending" ? { ...draft, status: "unknown" } : draft,
            ]),
          ),
        };
      },
    },
  ),
);

export function editZenDraft(key: string, patch: Draft) {
  useReading.setState((state) => ({
    drafts: { ...state.drafts, [key]: { ...state.drafts[key], ...patch } },
  }));
}

export async function sendZenDraft(
  key: string,
  send: () => Promise<AtomCommandResult<unknown, unknown> | null>,
  receipt?: ClientInfoItem,
) {
  const status = useReading.getState().drafts[key]?.status;
  if (status === "sending" || status === "sent") return;
  editZenDraft(key, { status: "sending" });
  const result = await send().catch((error: unknown) => {
    console.error("Zen follow-up delivery failed", error);
    return null;
  });
  if (result === null) {
    editZenDraft(key, { status: "failed" });
    return;
  }
  if (result._tag === "Success" && key.startsWith("ask:")) {
    const topic = key.slice("ask:".length);
    // A follow-up leaves the original request open. Undo returns to it without resending.
    useReading.setState((state) => ({
      drafts: Object.fromEntries(Object.entries(state.drafts).filter(([id]) => id !== key)),
      cursor:
        state.cursor.key === topic
          ? { key: null, later: [...state.cursor.later.filter((id) => id !== topic), topic] }
          : state.cursor,
    }));
    return;
  }
  if (result._tag === "Success" && receipt) {
    useReading.setState((state) => ({
      receipts: [
        receipt,
        ...state.receipts.filter(
          (item) => item.itemId !== receipt.itemId || item.environmentId !== receipt.environmentId,
        ),
      ].slice(0, 100),
      drafts: Object.fromEntries(Object.entries(state.drafts).filter(([id]) => id !== key)),
      cursor:
        state.cursor.key === "info:" + receipt.environmentId + ":" + receipt.itemId
          ? { ...state.cursor, key: null }
          : state.cursor,
    }));
    return;
  }
  editZenDraft(key, {
    status:
      result._tag === "Failure"
        ? isAtomCommandInterrupted(result) || isAtomCommandOutcomeUnknown(result)
          ? "unknown"
          : "failed"
        : "sent",
  });
}
