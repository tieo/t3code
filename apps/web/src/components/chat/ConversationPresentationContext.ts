import { createContext } from "react";

export const ConversationPresentationContext = createContext<{
  readonly holdSession: (threadKey: string) => () => void;
} | null>(null);
