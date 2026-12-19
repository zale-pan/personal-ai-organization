import { useCallback, useEffect, useRef, useState } from "react";
import type { Delegation, DelegationList, DelegationStatus } from "../../../../../packages/contracts/delegation.ts";
import type { WatchState } from "../../../../../packages/contracts/watch.ts";
import type { WorkSummary } from "../../../../../packages/graph/work-summary.ts";
import type { createApiClient } from "../../api.ts";
import type { WorkspaceBinding } from "../../types.ts";

export type Api = Pick<ReturnType<typeof createApiClient>, "fetchJson" | "postJson">;
export type Destination = { path: string; name: string };
export type Turn = { role: "assistant" | "user"; content: string };
export type Draft = { goal: string; paths: string[]; sourceMessageId?: string };
export const statusLabel: Record<DelegationStatus, string> = {
  planning: "正在分工", implementing: "正在执行", reviewing: "正在复核", ready: "待你审查",
  applied: "已采纳", reverted: "已回退", paused: "已暂停", blocked: "受阻",
  cancelled: "已取消", failed: "未完成", discarded: "已放弃",
};
export const running = (d: Delegation) => ["planning", "implementing", "reviewing"].includes(d.status);
export const needsAttention = (d: Delegation) => ["ready", "paused", "blocked", "failed"].includes(d.status);
export const pathKey = (path: string) => {
  const key = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Z]:|^\/\//i.test(key) ? key.toLowerCase() : key;
};
export const basename = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || path;
export const messageBytes = (text: string) => new TextEncoder().encode(text).length;

// A model's words and a task title never identify a navigation target. Match
// one live, visible owner record, and reject collisions or changed versions.
export function watchLinks(watch: WatchState | undefined, work: WorkSummary[]): WorkSummary[] {
  if (!watch || !["watching", "attention", "paused"].includes(watch.status) ||
      !(Date.parse(watch.expiresAt) > Date.now())) return [];
  const pending = watch.pendingItems ?? [];
  return pending.flatMap(ref => {
    if (!ref.id || !ref.taskId || (watch.taskId && watch.taskId !== ref.taskId)) return [];
    const same = (row: Pick<WorkSummary, "id" | "kind" | "taskId">) =>
      row.kind === ref.kind && row.id === ref.id && row.taskId === ref.taskId;
    if (pending.filter(same).length !== 1) return [];
    const matching = work.filter(same);
    const item = matching[0];
    if (matching.length !== 1 || item.group === "done" || item.supersededByPlanId ||
        (ref.updatedAt !== undefined && ref.updatedAt !== item.updatedAt)) return [];
    return [item];
  });
}

// A project address is a routing constraint. Even when no recent project
// matches, never silently deliver an addressed message to the current one.
export function projectAddress(input: string) {
  const match = /^(?:请|帮我|请帮我)?\s*托管[\s:：]+([^,，。；;：:\n]+)/u.exec(input.trim());
  return match?.[1].trim().replace(/^[「“"'《]|[」”"'》]$/gu, "");
}

export function findProjects(projects: Destination[], prompt: string) {
  const input = prompt.toLowerCase();
  const address = projectAddress(input);
  if (address) return projects.filter(p =>
    p.name.trim().toLowerCase() === address || basename(p.path).toLowerCase() === address);
  const candidates = projects.map(project => ({
    project, names: [project.name, basename(project.path)].map(name => name.toLowerCase()).filter(Boolean),
  }));
  const found = candidates.flatMap(({ project, names }) =>
    names.filter(name => input.includes(name)).map(name => ({ project, name })));
  const exact = found.filter(it => !found.some(other => other.name !== it.name && other.name.includes(it.name)));
  return Array.from(new Set(exact.map(item => item.project)));
}

// Only explicit chat turns are sent. Do not add paths, recent projects, role
// messages or previous conversations behind the user's back.
export function chatWindow(history: Turn[], text: string) {
  const turns: Turn[] = [{ role: "user", content: text }];
  let bytes = messageBytes(text);
  for (const turn of history.slice(-7).reverse()) {
    bytes += messageBytes(turn.content);
    if (bytes > 2200) break;
    turns.unshift(turn);
  }
  return turns;
}

export function suggestedPaths(text: string) {
  // A file name extracted from another project's absolute path could match
  // an unrelated local file. Only suggest paths already written as relative.
  if (/[a-z]:[\\/]|\\\\|(?:^|[\s"'“‘「(（])\/|\.\.[\\/]/i.test(text)) return [];
  const paths = text.match(/(?:[\w\u4e00-\u9fff.-]+\/)*[\w\u4e00-\u9fff-]+\.[a-zA-Z][\w-]{0,11}\b/g) ?? [];
  return Array.from(new Set(paths)).slice(0, 6);
}

export function scopeKey(binding: WorkspaceBinding | null) {
  return binding ? [binding.epoch, binding.instanceId, binding.projectId, binding.workspaceMode].join(":") : "";
}

// Component lifetime is keyed to the current binding. Refresh in response to
// notifications, with a slow fallback for a lost connection during execution.
export function useDelegations(api: Api, binding: WorkspaceBinding | null, visible: boolean, changeSeq?: number) {
  const [list, setList] = useState<DelegationList>();
  const [error, setError] = useState("");
  const flight = useRef<AbortController | null>(null);
  const checkingLogin = useRef<AbortController | null>(null);
  const scope = scopeKey(binding);
  const refresh = useCallback(async (afterProbe = false) => {
    // A reconnect or project event can arrive during a login probe. Do not
    // abort the owner's in-progress check with a background refresh.
    if (!binding || (!afterProbe && checkingLogin.current && !checkingLogin.current.signal.aborted)) return;
    flight.current?.abort();
    const request = flight.current = new AbortController();
    if (afterProbe) checkingLogin.current = request;
    const { signal } = request;
    try {
      const data = await api.fetchJson<DelegationList>("/api/delegations?viewerRoleId=owner", signal);
      if (signal.aborted) return;
      const actual = data.workspaceBinding;
      if (!actual || actual.projectId !== binding.projectId || actual.epoch !== binding.epoch ||
          actual.instanceId !== binding.instanceId || actual.workspaceMode !== "read-write") {
        setList(undefined);
        setError("项目已切换，请重新打开助手。");
        return;
      }
      setList(data);
      setError("");
      return data;
    } catch {
      if (!signal.aborted) setError("无法更新托管记录，请检查本地服务。");
    } finally {
      if (checkingLogin.current === request) checkingLogin.current = null;
    }
  }, [scope, api]);
  const active = list?.items.some(running);
  const watching = list?.watch?.status === "watching";
  useEffect(() => {
    void refresh();
    return () => flight.current?.abort();
  }, [refresh, visible]);
  useEffect(() => {
    if (!visible && !active && !watching && !changeSeq) return;
    const timer = setTimeout(() => void refresh(), 200);
    return () => clearTimeout(timer);
  }, [changeSeq, active, watching, visible, refresh]);
  useEffect(() => {
    if (!active && !watching && !visible) return;
    const timer = setInterval(() => void refresh(), active ? 5000 : 30000);
    const reconnect = () => void refresh();
    window.addEventListener("online", reconnect);
    return () => { clearInterval(timer); window.removeEventListener("online", reconnect); };
  }, [active, watching, visible, refresh]);
  // A sleeping laptop can miss events without going offline. Refresh the
  // local snapshot on return, including watches already waiting on the owner.
  useEffect(() => {
    if (!binding || (!visible && !active && !list?.watch && !error)) return;
    let timer: ReturnType<typeof setTimeout>;
    const wake = () => {
      if (document.hidden) return;
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 120);
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
    };
  }, [scope, active, visible, !!list?.watch, !!error, refresh]);
  const accept = (item: Delegation) => {
    flight.current?.abort();
    setList(old => old && ({ ...old, items: [item, ...old.items.filter(previous => previous.id !== item.id)] }));
    void refresh();
  };
  const acceptWatch = useCallback((watch: WatchState) => {
    flight.current?.abort();
    setList(old => old && old.watch?.id === watch.id && old.watch.revision > watch.revision ? old : old && ({ ...old, watch }));
    void refresh();
  }, [refresh]);
  return { list, error, refresh, accept, acceptWatch, active };
}
