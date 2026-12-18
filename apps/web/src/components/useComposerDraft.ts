import { useEffect, useMemo, useSyncExternalStore } from "react";
import { registerDraftFlushHandler } from "../platform.ts";
import { ComposerDraft } from "./composer-draft.ts";

export function useComposerDraft(
  workspaceRoot: string, projectId: string, viewer: string, conversationId: string, readOnly: boolean,
) {
  // Retain file handles while moving between conversations in this workspace
  // only. Changing project or viewer drops this cache.
  const cache = useMemo(() => new Map<string, ComposerDraft>(), [workspaceRoot, projectId, viewer, readOnly]);
  const draft = useMemo(() => cache.get(conversationId) ??
    new ComposerDraft({ workspaceRoot, projectId, viewer, conversationId }, readOnly),
  [cache, conversationId, workspaceRoot, projectId, viewer, readOnly]);
  const state = useSyncExternalStore(draft.subscribe, draft.getSnapshot);

  useEffect(() => {
    cache.set(conversationId, draft);
    void draft.load();
    return () => { void draft.flush(); };
  }, [cache, conversationId, draft]);

  useEffect(() => {
    const flushAll = async () => {
      const pending = [...cache.values()].filter(item => item.pending);
      const results = await Promise.all(pending.map(item => item.flush()));
      const failure = results.find(result => !result.ok);
      return {
        ok: !failure,
        dirty: pending.length > 0,
        saved: !failure && pending.length > 0,
        error: failure ? failure.message || "草稿保存失败，已保留当前输入。" : undefined,
      };
    };
    const unregister = registerDraftFlushHandler(flushAll);
    const onUnload = () => { void flushAll(); };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      unregister();
      window.removeEventListener("beforeunload", onUnload);
    };
  }, [cache]);
  return { draft, ...state };
}
