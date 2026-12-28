import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AwayRecord } from "../../platform.ts";
import type { State } from "../../types.ts";
import { awayItems, awaySnapshot, type AwayItem } from "./awayItems.ts";

type Scope = { workspaceRoot: string; projectId: string; viewer: string };
const storageKey = (scope: Scope) => "atelier:away:v1:" + JSON.stringify(scope);
const focused = () => document.visibilityState === "visible" && document.hasFocus();

// Never silently truncate a baseline. Every omitted task would turn into a
// false positive at the next launch. Large projects stay in memory instead.
function valid(value: unknown): value is AwayRecord {
  const record = value as Partial<AwayRecord> | undefined;
  if (!Array.isArray(record?.seen) || record.seen.length > 1024 ||
      !Array.isArray(record.pending) || record.pending.length > record.seen.length) return false;
  const keys = new Set<string>();
  for (const pair of record.seen) {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string" ||
        !/^task:[\w-]{1,128}$/.test(pair[0]) || !/^[a-z]{1,12}:[\w-]{1,128}:[a-z]{1,16}$/.test(pair[1]) || keys.has(pair[0])) return false;
    keys.add(pair[0]);
  }
  return record.pending.every(key => keys.delete(key));
}

async function read(scope: Scope) {
  if (window.desktopAPI?.recent.away) {
    const result = await window.desktopAPI.recent.away(scope);
    if (!result.ok) throw new Error("无法读取任务状态");
    return result.summary;
  }
  return JSON.parse(localStorage.getItem(storageKey(scope)) ?? "null") as unknown;
}

async function save(scope: Scope, summary: AwayRecord) {
  if (window.desktopAPI?.recent.away) {
    const result = await window.desktopAPI.recent.away({ ...scope, summary });
    if (!result.ok) throw new Error("无法保存任务状态");
  } else localStorage.setItem(storageKey(scope), JSON.stringify(summary));
}

function changes(state: State, record: AwayRecord, returning: boolean) {
  const snapshot = awaySnapshot(state);
  const next = { seen: Object.entries(snapshot), pending: [] as string[] };
  if (!returning && !record.pending.length) return { items: [], next };
  const seen = Object.fromEntries(record.seen);
  // Foreground changes can retire stale notices, but only changes made while
  // away can add one. Rebuild titles and file links from the current view.
  const before = { ...(returning ? seen : snapshot) };
  for (const key of record.pending) if (seen[key] === snapshot[key]) delete before[key];
  const items = awayItems(state, before);
  next.pending = items.map(item => item.key).sort();
  return { items, next };
}

type Session = {
  update(state: State, caughtUp: number): void;
  dismiss(item?: AwayItem): boolean;
};

export function useAwaySummary(state: State | null, viewer: string, catchUp: () => number | undefined, caughtUp: number) {
  const binding = state?.workspaceBinding;
  const eligible = !!(viewer === "owner" && state?.bound && state.workspaceMode === "read-write" &&
    binding?.workspaceMode === "read-write" && binding.root && binding.projectId && binding.instanceId && Number.isSafeInteger(binding.epoch) &&
    binding.projectId === state.workspace?.projectId && Array.isArray(state.workSummary) &&
    state.conversations?.length && state.conversations.every(c => c.projectId === binding.projectId));
  const scope = useMemo(() => eligible && binding
    ? { workspaceRoot: binding.root, projectId: binding.projectId, viewer } : null,
    [eligible, binding?.root, binding?.projectId, binding?.epoch, binding?.instanceId, viewer]);
  const memory = useRef(new Map<string, AwayRecord>());
  const session = useRef<Session>(undefined);
  const [view, setView] = useState<{ scope: Scope; items: AwayItem[] }>();

  useLayoutEffect(() => {
    setView(undefined);
    if (!scope || !state) return;
    const key = storageKey(scope);
    let current = state;
    let visible = focused();
    let disposed = false;
    let temporary = false;
    let record: AwayRecord | undefined;
    let items: AwayItem[] = [];
    let returning = true;
    let awaiting: number | undefined;
    const remember = (next: AwayRecord) => {
      if (record && JSON.stringify(record) === JSON.stringify(next)) return;
      record = next;
      memory.current.set(key, next);
      if (temporary || !valid(next)) return;
      void save(scope, next).catch(() => { temporary = true; });
    };
    const publish = () => {
      if (!record || !visible) return;
      const result = changes(current, record, returning);
      remember(result.next);
      if (items.length || result.items.length) setView({ scope, items: result.items });
      items = result.items;
      returning = awaiting !== undefined;
    };
    const visibility = () => {
      if (visible === focused()) return;
      visible = !visible;
      if (!visible) return;
      // Include updates received in the background immediately. An older
      // request may still be in flight, so keep comparing until the queued
      // return snapshot has actually arrived.
      returning = true;
      awaiting = catchUp();
      publish();
    };
    session.current = {
      update(next, delivered) {
        current = next;
        if (awaiting === delivered) awaiting = undefined;
        publish();
      },
      dismiss(item) {
        if (!visible || !record || (item && !items.includes(item))) return false;
        items = item ? items.filter(entry => entry !== item) : [];
        remember({ ...record, pending: items.map(entry => entry.key).sort() });
        setView({ scope, items });
        return true;
      },
    };
    const load = async () => {
      const cached = memory.current.get(key);
      const saved = cached ?? await read(scope).catch(() => { temporary = true; });
      if (disposed) return;
      if (cached) record = cached;
      else {
        const baseline = { seen: Object.entries(awaySnapshot(state)), pending: [] };
        if (valid(saved) && valid(baseline)) record = saved;
        else remember(baseline);
      }
      publish();
    };
    void load();
    window.addEventListener("focus", visibility);
    window.addEventListener("blur", visibility);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      disposed = true;
      session.current = undefined;
      window.removeEventListener("focus", visibility);
      window.removeEventListener("blur", visibility);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [scope, catchUp]);
  useLayoutEffect(() => {
    if (state && scope) session.current?.update(state, caughtUp);
  }, [state, scope, caughtUp]);
  return {
    items: view?.scope === scope ? view.items : [],
    dismiss: (item?: AwayItem) => view?.scope === scope && !!session.current?.dismiss(item),
  };
}
