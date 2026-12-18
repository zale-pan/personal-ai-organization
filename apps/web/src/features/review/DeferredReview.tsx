import { lazy, Suspense, useRef, useState } from "react";
import { flushActiveDrafts } from "../../platform.ts";
import type { ReviewPageProps } from "./ReviewPage.tsx";

export type { ReviewSession } from "./ReviewPage.tsx";

// Browsers can cache a failed module fetch for the lifetime of this document.
// Offer a deliberate reload, after the user has a chance to keep working.
function LoadFailure({ onBack }: ReviewPageProps) {
  const refreshing = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const reload = async () => {
    if (refreshing.current) return;
    refreshing.current = true;
    setBusy(true);
    try {
      const result = await flushActiveDrafts();
      if (!result.ok) throw new Error(result.error || "草稿保存失败，请返回对话检查。");
      window.location.reload();
    } catch (reason) {
      refreshing.current = false;
      setBusy(false);
      setError(reason instanceof Error ? reason.message : "草稿保存失败，请返回对话检查。");
    }
  };
  return <section className="at-board" aria-label="审查改动">
    <header className="at-head">
      <h1>审查改动</h1>
      <button type="button" className="btn btn-ghost" disabled={busy} onClick={onBack}>← 返回</button>
    </header>
    <div className="at-empty">
      <p role="alert">{error || "审查界面加载失败。请确认本地服务已恢复，再刷新应用。"}</p>
      <p>刷新后请从项目任务重新打开审查，未发送的附件需要重新选择。</p>
      <button type="button" className="btn btn-soft" disabled={busy} onClick={() => void reload()}>
        {busy ? "正在保存…" : "保存草稿并刷新应用"}
      </button>
    </div>
  </section>;
}

const Screen = lazy(async () => {
  try {
    const module = await import("./ReviewPage.tsx");
    return { default: module.ReviewPage };
  } catch {
    return { default: LoadFailure };
  }
});

export function ReviewPage(props: ReviewPageProps) {
  return <Suspense fallback={<p className="at-empty" role="status">正在打开审查…</p>}>
    <Screen {...props} />
  </Suspense>;
}
