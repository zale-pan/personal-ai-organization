import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { MESSAGE_PAGE_SIZE, type createApiClient } from "../api.ts";
import type { Message, MessagePage, WorkspaceBinding } from "../types.ts";
import type { Question } from "../../../../packages/contracts/question.ts";

interface WindowPage {
  messages: Message[];
  hasMore: boolean;
  hasNewer: boolean;
}
type Direction = "before" | "after" | "around";
type HistoryResponse = {
  workspaceBinding: WorkspaceBinding;
  messages: Message[];
  messagePage: MessagePage;
};

const MAX_WINDOW = 4 * MESSAGE_PAGE_SIZE;

function joinPages(left: WindowPage, right: WindowPage, direction: "before" | "after"): WindowPage {
  const messages = [...new Map([...left.messages, ...right.messages].map(m => [m.id, m])).values()];
  const trimmed = messages.length > MAX_WINDOW;
  return {
    messages: direction === "before" ? messages.slice(0, MAX_WINDOW) : messages.slice(-MAX_WINDOW),
    hasMore: left.hasMore || (trimmed && direction === "after"),
    hasNewer: right.hasNewer || (trimmed && direction === "before"),
  };
}

// History is a bounded reading window. The latest page remains independent for
// handoff, composer and navigation, even while the reader is years further back.
function withLatest(page: WindowPage, latest: WindowPage): WindowPage {
  const end = page.messages.at(-1)?.id;
  const overlap = latest.messages.findIndex(m => m.id === end);
  if (overlap < 0) return { ...page, hasNewer: true };
  if (page.hasNewer && overlap + 1 < latest.messages.length) return page;
  return joinPages(page, { ...latest, messages: latest.messages.slice(overlap + 1) }, "before");
}

interface Options {
  api: ReturnType<typeof createApiClient>;
  seeking?: boolean;
  viewer: string;
  conversationId?: string;
  binding?: WorkspaceBinding | null;
  messages?: Message[];
  messagePage?: MessagePage;
  closeSearch: () => void;
  onNavigate: () => void;
}

export function useTimelineWindow({ api, viewer, conversationId, binding, messages, messagePage, closeSearch, onNavigate, seeking }: Options) {
  const scope = JSON.stringify([binding?.instanceId, binding?.epoch, binding?.projectId, binding?.workspaceMode, viewer, conversationId]);
  const latest = useMemo<WindowPage>(() => ({
    messages: messages ?? [], hasMore: !!messagePage?.hasMore, hasNewer: false,
  }), [messages, messagePage]);
  const [history, setHistory] = useState<{ scope: string; page: WindowPage }>();
  const [busy, setBusy] = useState<Direction>();
  const [error, setError] = useState("");
  const [goLatest, setGoLatest] = useState(0);
  // A confirmed POST can update the tail before the next event snapshot.
  // Keep only the most recent local id in this mounted conversation.
  const own = useMemo(() => ({ id: "" }), [scope]);
  // Outline and find live outside the message stream. Let the mounted reader
  // take a position snapshot just before either of them navigates.
  const originReader = useRef<(() => void) | null>(null);
  const markOrigin = useCallback(() => {
    // Capture the current layout before a jump collapses temporary previews.
    originReader.current?.();
    onNavigate();
  }, [onNavigate]);
  const [returned, setReturned] = useState(0);
  const [pageRevision, setPageRevision] = useState(0);
  const request = useRef<AbortController | null>(null);
  const current = useMemo(() => history?.scope === scope && latest.messages.length
    ? withLatest(history.page, latest) : latest, [history, latest, scope]);

  useLayoutEffect(() => {
    setHistory(undefined);
    setError("");
    setBusy(undefined);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [scope]);

  const read = useCallback(async <T extends { workspaceBinding: WorkspaceBinding }>(
    params: Record<string, string>, signal: AbortSignal,
  ) => {
    if (!binding || !conversationId) throw new Error("请先选择对话。");
    const query = new URLSearchParams(params);
    if (viewer !== "owner") query.set("roleId", viewer);
    const response = await api.fetchJson<T>("/api/conversations/" + encodeURIComponent(conversationId) + "/messages?" + query, signal);
    const actual = response.workspaceBinding;
    if (!actual || actual.root !== binding.root || actual.instanceId !== binding.instanceId || actual.epoch !== binding.epoch ||
        actual.projectId !== binding.projectId || actual.workspaceMode !== binding.workspaceMode) {
      throw new Error("项目已切换，请重新查找。");
    }
    return response;
  }, [api, binding, conversationId, viewer]);

  const load = async (direction: Direction, id: string, cancel?: AbortSignal) => {
    if (cancel?.aborted) return;
    request.current?.abort();
    const controller = request.current = new AbortController();
    const abort = () => controller.abort();
    cancel?.addEventListener("abort", abort, { once: true });
    setBusy(direction);
    setError("");
    try {
      const result = await read<HistoryResponse>({ [direction]: id, limit: String(MESSAGE_PAGE_SIZE) }, controller.signal);
      if (controller.signal.aborted) return;
      if (!result.messages.length || result.messages.some(m => (m.conversationId ?? "default") !== conversationId) ||
          (direction === "around" && !result.messages.some(m => m.id === id))) {
        throw new Error("消息不可用");
      }
      const fetched = { messages: result.messages, ...result.messagePage };
      const page = direction === "around" ? fetched :
        direction === "before" ? joinPages(fetched, current, "before") : joinPages(current, fetched, "after");
      setHistory({ scope, page });
      setPageRevision(rev => rev + 1);
    } catch {
      if (!controller.signal.aborted) {
        setError(direction === "around" ? "无法定位这条消息，请重新查找。" : "加载失败，请重试。");
      }
    } finally {
      cancel?.removeEventListener("abort", abort);
      if (request.current === controller) {
        request.current = null;
        setBusy(undefined);
      }
    }
  };

  function latestPage() {
    request.current?.abort();
    setHistory(undefined);
    setError("");
    setGoLatest(n => n + 1);
    closeSearch();
  }

  const search = async (q: string, signal: AbortSignal) => {
    const data = await read<{ workspaceBinding: WorkspaceBinding; conversationId: string; messageIds: string[] }>({ q }, signal);
    if (data.conversationId !== conversationId) throw new Error("对话已切换，请重新查找。");
    return data.messageIds;
  };
  const firstUnread = useCallback(async (seen: number, signal: AbortSignal) => {
    const result = await read<{
      workspaceBinding: WorkspaceBinding; conversationId: string; viewerRoleId: string; messageId: string | null;
    }>({ seen: String(seen) }, signal);
    if (result.conversationId !== conversationId || result.viewerRoleId !== viewer ||
        result.workspaceBinding.root !== binding?.root || !result.messageId) throw new Error("未读消息已不可用。");
    return result.messageId;
  }, [binding?.root, conversationId, read, viewer]);
  const earlierQuestions = useCallback(async (before: string | undefined, signal: AbortSignal, question?: string) => {
    const result = await read<{
      workspaceBinding: WorkspaceBinding; conversationId: string; viewerRoleId: string;
      questions: Question[]; more: boolean;
    }>({ outline: "1", ...(before && { before }), ...(question && { question }) }, signal);
    if (result.conversationId !== conversationId || result.viewerRoleId !== viewer ||
        result.workspaceBinding.root !== binding?.root) throw new Error("对话已切换。");
    return result;
  }, [binding?.root, conversationId, read, viewer]);
  return {
    scope, returned,
    earlierQuestions,
    messages: current.messages,
    search: latest.hasMore ? search : undefined,
    paging: {
      busy, error, pageRevision, goLatest, seeking, firstUnread, markOrigin, originReader,
      tail: latest.messages, viewer, closeSearch, onNavigate, own,
      acknowledgeOwn: (id: string) => { own.id = id; },
      finishReturn: () => { closeSearch(); setReturned(n => n + 1); },
      before: current.hasMore ? () => load("before", current.messages[0].id) : undefined,
      after: current.hasNewer ? () => load("after", current.messages.at(-1)!.id) : undefined,
      reveal: (id: string, signal?: AbortSignal) => load("around", id, signal),
      latestPage,
    },
  };
}

export type TimelinePaging = ReturnType<typeof useTimelineWindow>["paging"];
