import { createRoot } from "react-dom/client";
import { ReviewPage, type ReviewSession } from "../../../apps/web/src/features/review/ReviewPage.tsx";
import type { ReviewQueueEntry } from "../../../apps/web/src/features/review/reviewQueue.ts";
import type { ReviewContext } from "../../../apps/web/src/features/review/ReviewConversation.tsx";
import "../../../apps/web/src/styles.css";

const root = createRoot(document.querySelector("#root")!);
const session = new Map<string, ReviewSession>();
const binding = { root: "/demo", instanceId: "fixture", projectId: "demo", epoch: 1, workspaceMode: "read-write" as const };

async function json<T>(path: string, signal?: AbortSignal, body?: unknown): Promise<T> {
  const res = await fetch(path, { signal, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
  const result = await res.json();
  if (!res.ok) throw Object.assign(new Error(result.error), { status: res.status });
  return result as T;
}
const post = <T,>(path: string, data: unknown) => json<T>(path, undefined, data);
function render() {
  const params = new URLSearchParams(location.search);
  const context = params.get("conversation");
  const id = params.get("id") ?? "round-1";
  const queue: ReviewQueueEntry[] = params.getAll("review").map(id => ({
    id, key: "round:" + id, kind: "round", taskId: "task-" + id, title: "审阅 " + id,
  }));
  const index = queue.findIndex(item => item.id === id);
  const html = document.documentElement.dataset;
  root.render(<ReviewPage id={id} kind={params.has("direct") ? "direct" : "round"}
    onOpened={() => { html.opened = String(Number(html.opened ?? 0) + 1); }}
    continuous={index < 0 ? undefined : {
      position: index + 1, total: queue.length, previous: queue[index - 1], next: queue[index + 1],
      choices: queue.flatMap((entry, i) => i === index ? [] : [{ entry, ordinal: i + 1 }]),
      ordinal: params.has("ordinal") ? Number(params.get("ordinal")) : undefined,
      size: params.has("size") ? Number(params.get("size")) : undefined,
      pendingCount: params.has("pending") ? Number(params.get("pending")) : undefined,
      onFocusedChange: focused => { html.focused = String(focused); },
      focused: params.has("focused") ? params.get("focused") === "true" : undefined,
      move(entry, focused) {
        params.set("id", entry.id);
        params.set("focused", String(focused));
        history.replaceState(null, "", "?" + params);
        render();
      },
    }}
    conversation={context ? JSON.parse(context) as ReviewContext : undefined}
    viewerRoleId={params.get("viewer") ?? "owner"} readOnly={params.has("readOnly")} session={session}
    workspaceBinding={binding} fetchJson={json} postJson={post} onRefresh={async () => {}}
    onBack={() => root.render(<button onClick={render}>重新进入</button>)}
    onRevise={draft => { document.title = draft.title; }} />);
}

render();
window.addEventListener("popstate", render);
