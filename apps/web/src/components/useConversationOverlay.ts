import { createContext, useContext, useLayoutEffect, type Dispatch, type SetStateAction } from "react";

// Native dialogs block interaction, but the conversation underneath still
// receives replies. Don't mark them read until the last reader closes.
export const ConversationOverlay = createContext<Dispatch<SetStateAction<number>> | null>(null);

export function useConversationOverlay(open = true) {
  const count = useContext(ConversationOverlay);
  useLayoutEffect(() => {
    if (!open || !count) return;
    count(n => n + 1);
    return () => count(n => n - 1);
  }, [count, open]);
}
