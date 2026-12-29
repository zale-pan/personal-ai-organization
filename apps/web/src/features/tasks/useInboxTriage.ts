import { useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { WorkSummary } from "../../../../../packages/graph/work-summary.ts";
import type { State } from "../../types.ts";
import { inboxCategory, inboxKeys, inboxScope, parseUntil, wakeAt, type DeferUntil } from "./inboxTriage.ts";

const readError = "无法读取本机的“稍后”记录，已显示所有待办。";
const writeError = "无法更新“稍后”，请检查本机存储后重试。";

function readWeb(scope: string) {
  const records = new Map<string, string>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(scope) || !/^[a-f0-9]{16}$/.test(key.slice(scope.length))) continue;
      const raw = localStorage.getItem(key);
      if (raw !== null) records.set(key, raw);
    }
    return records;
  } catch {
    return undefined;
  }
}

// Keep only the last desktop binding in memory. A return from review needs
// its list immediately, before TaskBoard restores focus and scroll position.
type Session = {
  id: string;
  records?: Map<string, string>;
  error: string;
  pending: Set<string>;
  notify?: () => void;
};
let desktopCache: Session | undefined;

export function useInboxTriage(state: State, enabled: boolean) {
  const scope = inboxScope(state, enabled);
  const keys = useMemo(() => inboxKeys(state, scope), [scope, state.workSummary, state.developmentRounds, state.collaboration]);
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const [failure, setFailure] = useState<{ scope: string; message: string }>();
  const binding = state.workspaceBinding;
  const desktop = typeof window !== "undefined" && !!window.desktopAPI;
  const api = desktop ? window.desktopAPI?.recent?.inbox : undefined;
  const request = useMemo(() => desktop && scope && binding
    ? { workspaceRoot: binding.root, projectId: binding.projectId, viewer: "owner" as const } : undefined,
    [desktop, scope, binding?.epoch, binding?.instanceId]);
  const session = useMemo<Session | undefined>(() => {
    if (!request) return;
    const id = JSON.stringify([scope, binding?.epoch, binding?.instanceId]);
    return desktopCache?.id === id ? desktopCache : { id, error: "", pending: new Set() };
  }, [request]);
  const web = useMemo(() => scope && !desktop ? readWeb(scope) : undefined, [scope, desktop, revision]);
  const records = desktop ? session?.records : web;
  const previous = useRef<Set<string>>(new Set());
  const now = Date.now();
  const deadlines = new Map<string, number>();
  let next = Infinity;
  for (const [key, raw] of records ?? []) {
    const time = parseUntil(raw, now);
    if (time !== undefined) {
      deadlines.set(key, time);
      next = Math.min(next, time);
    }
  }

  useLayoutEffect(() => {
    setFailure(undefined);
    if (!scope) return;
    let disposed = false;
    if (session && request) {
      desktopCache = session;
      session.notify = refresh;
      const load = async () => {
        try {
          const result = await api?.(request);
          if (!result?.ok || !result.entries) throw new Error();
          if (disposed) return;
          session.records = new Map(Object.entries(result.entries).map(([key, time]) => [scope + key, String(time)]));
          session.error = "";
        } catch {
          if (disposed) return;
          session.records = undefined;
          session.error = readError;
        }
        refresh();
      };
      if (!session.records) void load();
    }
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key.startsWith(scope)) refresh();
    };
    window.addEventListener("storage", changed);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      disposed = true;
      if (session) session.notify = undefined;
      window.removeEventListener("storage", changed);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [scope, request, session, api]);

  useLayoutEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(refresh, Math.max(0, next - Date.now()));
    return () => window.clearTimeout(timer);
  }, [next, revision]);

  const saveDesktop = (key: string, until: number | null) => {
    if (!session || !api || !records || !request || !scope || session.pending.has(key)) return false;
    const before = records.get(key);
    session.pending.add(key);
    if (until === null) records.delete(key);
    else records.set(key, String(until));
    session.error = "";
    const change = { key: key.slice(scope.length), until };
    const save = async () => {
      try {
        if (!(await api({ ...request, change })).ok) throw new Error();
      } catch {
        if (before === undefined) records.delete(key);
        else records.set(key, before);
        session.error = writeError;
      } finally {
        session.pending.delete(key);
        session.notify?.();
      }
    };
    void save();
    refresh();
    return true;
  };

  useLayoutEffect(() => {
    const active = new Set(keys.values());
    // Forget observed transitions immediately. An unfamiliar key may be for
    // a newer version in another window, so leave it alone until it expires.
    for (const [key, raw] of records ?? []) {
      if (deadlines.has(key) && (!previous.current.has(key) || active.has(key))) continue;
      if (desktop) {
        if (!deadlines.has(key)) records?.delete(key);
        else saveDesktop(key, null);
        continue;
      }
      try {
        if (localStorage.getItem(key) === raw) {
          localStorage.removeItem(key);
          refresh();
        }
      } catch { /* An invalid record is ignored even when cleanup is blocked. */ }
    }
    previous.current = active;
  }, [keys, records, next]);

  const until = (item: WorkSummary) => deadlines.get(keys.get(item) ?? "");
  const update = (item: WorkSummary, when?: DeferUntil) => {
    const key = keys.get(item);
    if (!scope || !key || !records) return false;
    if (desktop) return saveDesktop(key, when ? wakeAt(when, Date.now()) : null);
    try {
      if (when) localStorage.setItem(key, String(wakeAt(when, Date.now())));
      else localStorage.removeItem(key);
      setFailure(undefined);
      refresh();
      return true;
    } catch {
      setFailure({ scope, message: writeError });
      return false;
    }
  };
  return {
    category: (item: WorkSummary) => until(item) ? "later" as const : inboxCategory(item),
    until,
    defer: (item: WorkSummary, when: DeferUntil) => update(item, when),
    restore: (item: WorkSummary) => update(item),
    loading: !!session && !records && !session.error,
    canChange: (item: WorkSummary) => !!records && keys.has(item) && !session?.pending.has(keys.get(item)!),
    enabled: !!scope && !!records,
    error: session?.error ?? (scope && !records ? readError : failure && failure.scope === scope ? failure.message : ""),
  };
}
