import { createContext } from "react";

export const ConversationPresentationContext = createContext<{
  readonly holdSession: (threadKey: string) => () => void;
  readonly zenHost: HTMLElement | null;
} | null>(null);
