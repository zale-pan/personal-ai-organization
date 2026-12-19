import { useRef, useState } from "react";
import type { ConversationItem } from "../types.ts";

type Mode = ConversationItem["mode"];
interface Selection {
  desired?: Mode;
  error?: string;
  uncertain?: boolean;
}
interface Change {
  id: string;
  next: Mode;
  save: (mode: Mode) => Promise<Mode>;
  read: () => Promise<Mode | undefined>;
  commit: (mode: Mode) => void;
}

// One write at a time per conversation. Changing the selection while a
// request is travelling only replaces the desired value, never the draft.
export function useConversationModes() {
  const selections = useRef(new Map<string, Selection>());
  const [snapshot, setSnapshot] = useState(new Map<string, Selection>());
  const version = useRef(0);
  const confirmed = useRef(new Map<string, { version: number; mode: Mode }>());

  function reset() {
    selections.current.clear();
    confirmed.current.clear();
    setSnapshot(new Map());
  }

  // A full state or workbench fetch may have started before a successful
  // PATCH. Keep the newer mode, but still accept the rest of that snapshot.
  function reconcile(items: ConversationItem[] | undefined, startedAt: number) {
    if (!items || startedAt === version.current) return items;
    return items.map(item => {
      const write = confirmed.current.get(item.id);
      return write && write.version > startedAt ? { ...item, mode: write.mode } : item;
    });
  }

  async function change({ id, next, save, read, commit }: Change) {
    const existing = selections.current.get(id);
    const pending: Selection = existing?.desired ? existing : {};
    pending.desired = next;
    selections.current.set(id, pending);
    setSnapshot(previous => new Map(previous).set(id, { desired: next }));
    if (existing === pending) return;

    while (selections.current.get(id) === pending) {
      const requested: Mode = pending.desired!;
      let actual: Mode | undefined;
      try {
        actual = await save(requested);
      } catch {
        // The server may have committed a write even if its response was
        // lost. Re-read only conversation metadata before allowing a send.
        if (selections.current.get(id) !== pending) return;
        actual = await read().catch(() => undefined);
      }
      if (selections.current.get(id) !== pending) return;
      if (actual) {
        confirmed.current.set(id, { mode: actual, version: ++version.current });
        commit(actual);
      }
      if (actual === pending.desired) {
        selections.current.delete(id);
      } else if (pending.desired !== requested) {
        continue;
      } else {
        selections.current.set(id, actual ? {
          error: "模式切换失败，当前仍为「" + (actual === "build" ? "快速修改" : "讨论") + "」。请重试。",
        } : {
          uncertain: true,
          error: "暂时无法确认工作模式。请重新选择模式后再发送。",
        });
      }
      const selection = selections.current.get(id);
      setSnapshot(previous => {
        const result = new Map(previous);
        if (selection) result.set(id, selection);
        else result.delete(id);
        return result;
      });
      return;
    }
  }

  return { snapshot, change, reset, reconcile, version };
}
