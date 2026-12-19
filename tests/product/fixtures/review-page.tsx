import { createRoot } from "react-dom/client";
import { ReviewPage, type ReviewSession } from "../../../apps/web/src/features/review/ReviewPage.tsx";
import type { ReviewContext } from "../../../apps/web/src/features/review/ReviewConversation.tsx";
import "../../../apps/web/src/styles.css";

const root = createRoot(document.querySelector("#root")!);
const session = new Map<string, ReviewSession>();
const binding = { root: "/demo", instanceId: "fixture", projectId: "demo", epoch: 1, workspaceMode: "read-write" as const };

async function json<T>(path: string, signal?: AbortSignal, body?: unknown): Promise<T> {
  const res = await fetch(path, { signal, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error);
  return result as T;
}
const post = <T,>(path: string, data: unknown) => json<T>(path, undefined, data);
function render() {
  const params = new URLSearchParams(location.search);
  const context = params.get("conversation");
  root.render(<ReviewPage id={params.get("id") ?? "round-1"} kind={params.has("direct") ? "direct" : "round"}
    conversation={context ? JSON.parse(context) as ReviewContext : undefined}
    viewerRoleId={params.get("viewer") ?? "owner"} readOnly={params.has("readOnly")} session={session}
    workspaceBinding={binding} fetchJson={json} postJson={post} onRefresh={async () => {}}
    onBack={() => root.render(<button onClick={render}>重新进入</button>)}
    onRevise={draft => { document.title = draft.title; }} />);
}

render();
window.addEventListener("popstate", render);
