import { useEffect, useState } from "react";
import type { createApiClient } from "../api.ts";
import type { WorkspaceBinding } from "../types.ts";

export type MessageHit = { id: string; conversationId: string; snippet: string };
type SearchPage = { hits: MessageHit[]; more: boolean };
type SearchResponse = SearchPage & { workspaceBinding: WorkspaceBinding; viewerRoleId: string };

export function useProjectMessageSearch(
  api: ReturnType<typeof createApiClient>, binding: WorkspaceBinding | null | undefined,
  viewer: string, query: string, before?: string,
) {
  const [page, setPage] = useState<SearchPage & { key: string; error?: string }>();
  const { instanceId, epoch, projectId, root, workspaceMode } = binding ?? {};
  const key = JSON.stringify([instanceId, epoch, projectId, root, workspaceMode, viewer, query, before]);
  const enabled = !!query && !!projectId;
  const tooLong = query.length > 256;
  useEffect(() => {
    setPage(undefined);
    if (!enabled || tooLong) return;
    const abort = new AbortController();
    const timer = setTimeout(async () => {
      const params = new URLSearchParams({ q: query });
      if (before) params.set("before", before);
      if (viewer !== "owner") params.set("roleId", viewer);
      try {
        const result = await api.fetchJson<SearchResponse>("/api/conversations/messages/search?" + params, abort.signal);
        if (abort.signal.aborted) return;
        const current = result.workspaceBinding;
        if (!current || current.epoch !== epoch || current.instanceId !== instanceId || current.projectId !== projectId ||
            current.root !== root || current.workspaceMode !== workspaceMode || result.viewerRoleId !== viewer) {
          throw new Error();
        }
        setPage({ key, hits: result.hits, more: result.more });
      } catch {
        if (!abort.signal.aborted) setPage({ key, hits: [], more: false, error: "暂时无法搜索消息" });
      }
    }, before ? 0 : 180);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [api, enabled, tooLong, key, query, before, viewer, instanceId, epoch, projectId, root, workspaceMode]);

  const result = page?.key === key ? page : undefined;
  return {
    hits: result?.hits ?? [], more: result?.more, pending: enabled && !tooLong && !result,
    error: tooLong ? "关键词过长" : result?.error,
  };
}
