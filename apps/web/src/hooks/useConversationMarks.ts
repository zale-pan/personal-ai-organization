import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ConversationMarks } from "../platform.ts";
import type { ConversationItem, WorkspaceBinding } from "../types.ts";

type Scope = { workspaceRoot: string; projectId: string; viewer: string };
const storageKey = (scope: Scope) => "atelier:conversation-marks:v1:" + JSON.stringify(scope);

function parseMarks(value: unknown): ConversationMarks {
  const raw = value as Partial<ConversationMarks> | null;
  return {
    pins: Array.isArray(raw?.pins) ? raw.pins.filter(id => typeof id === "string") : [],
    seen: Array.isArray(raw?.seen) ? raw.seen.filter(pair => Array.isArray(pair) && pair.length === 2 &&
      typeof pair[0] === "string" && Number.isSafeInteger(pair[1]) && pair[1] >= 0) : [],
  };
}

async function load(scope: Scope) {
  if (window.desktopAPI?.recent.marks) {
    const result = await window.desktopAPI.recent.marks(scope);
    if (!result.ok) throw new Error("无法读取本机对话标记");
    return parseMarks(result.marks);
  }
  return parseMarks(JSON.parse(localStorage.getItem(storageKey(scope)) ?? "null"));
}

async function save(scope: Scope, marks: ConversationMarks) {
  if (window.desktopAPI?.recent.marks) {
    const result = await window.desktopAPI.recent.marks({ ...scope, marks });
    if (!result.ok) throw new Error("无法保存本机对话标记");
  } else localStorage.setItem(storageKey(scope), JSON.stringify(marks));
}

function focused() {
  return document.visibilityState === "visible" && document.hasFocus();
}

export function useConversationMarks(binding: WorkspaceBinding | null | undefined, viewer: string,
    conversations: ConversationItem[], readingId: string | null) {
  const scope = useMemo(() => binding?.workspaceMode === "read-write" && binding.root && binding.projectId && viewer
    ? { workspaceRoot: binding.root, projectId: binding.projectId, viewer } : null,
  [binding?.root, binding?.projectId, binding?.workspaceMode, viewer]);
  const [visible, setVisible] = useState(focused);
  const [record, setRecord] = useState<{ scope: Scope; marks: ConversationMarks }>();
  const [temporary, setTemporary] = useState(false);
  const saved = useRef<ConversationMarks | null>(null);
  useLayoutEffect(() => () => { saved.current = null; }, [scope]);
  useEffect(() => {
    const update = () => setVisible(focused());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  useEffect(() => {
    if (!scope) return;
    let disposed = false;
    setTemporary(false);
    void load(scope).then(marks => {
      if (disposed) return;
      saved.current = marks;
      setRecord({ scope, marks });
    }, () => {
      if (disposed) return;
      setTemporary(true);
      setRecord({ scope, marks: { seen: [], pins: [] } });
    });
    return () => { disposed = true; };
  }, [scope]);

  const current = record?.scope === scope ? record?.marks : undefined;
  const { marks, unread } = useMemo(() => {
    const unread = new Map<string, number>();
    // A switch can briefly expose an empty list or rows from the last binding.
    // Never prune saved IDs or create a baseline from that intermediate view.
    if (!current || !scope || !conversations.length || conversations.some(c =>
      c.projectId !== scope.projectId || !Number.isSafeInteger(c.messageCount) || c.messageCount < 0)) {
      return { marks: undefined, unread };
    }
    const seen = new Map(current.seen);
    const ids = new Set<string>();
    let changed = false;
    for (const c of conversations) {
      ids.add(c.id);
      const previous = seen.get(c.id);
      // The first visible count is a baseline, never a notification. Renames
      // and background work can change updatedAt without adding a message.
      if (previous === undefined || previous > c.messageCount ||
          (c.id === readingId && visible && previous !== c.messageCount)) {
        seen.set(c.id, c.messageCount);
        changed = true;
      } else if (previous < c.messageCount) unread.set(c.id, c.messageCount - previous);
    }
    for (const id of seen.keys()) if (!ids.has(id)) { seen.delete(id); changed = true; }
    const pins = current.pins.filter(id => ids.has(id));
    const marks = changed || pins.length !== current.pins.length ? { seen: [...seen], pins } : current;
    return { marks, unread };
  }, [current, scope, conversations, readingId, visible]);
  useLayoutEffect(() => {
    if (!scope || !marks) return;
    if (marks !== current) setRecord({ scope, marks });
    if (temporary || saved.current === marks) return;
    saved.current = marks;
    void save(scope, marks).catch(() => {
      if (saved.current === marks) setTemporary(true);
    });
  }, [scope, marks, current, temporary]);

  const pins = marks?.pins ?? [];
  const togglePin = (id: string) => {
    if (!scope || !marks || !marks.seen.some(([key]) => key === id)) return;
    const next = pins.includes(id) ? pins.filter(key => key !== id) : [id, ...pins];
    setRecord({ scope, marks: { ...marks, pins: next } });
  };
  // Keep the pre-read count available for this commit even when the navigation
  // badge clears as soon as the reader follows the end of the conversation.
  const previousCount = (id: string) => current?.seen.find(([key]) => key === id)?.[1];
  return { pins, unread, togglePin, ready: !!marks, temporary, previousCount, visible };
}
