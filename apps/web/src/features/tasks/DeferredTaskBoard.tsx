import { lazy, Suspense } from "react";
import type { TaskBoard as BoardScreen } from "./TaskBoard.tsx";

export type { Board, BoardBookmark } from "./TaskBoard.tsx";

type BoardProps = Parameters<typeof BoardScreen>[0];

function Placeholder({ page, onChat, failed }: Pick<BoardProps, "page" | "onChat"> & { failed?: boolean }) {
  const title = page === "inbox" ? "待我处理" : "项目任务";
  return <section className="at-board">
    <div className="at-empty">
      {failed
        ? <p role="alert">{title}加载失败。请确认本地服务已恢复，再刷新应用。</p>
        : <p role="status">正在打开{title}…</p>}
      <button type="button" className="btn btn-ghost" onClick={() => onChat()}>返回对话</button>
    </div>
  </section>;
}

const Screen = lazy(async () => {
  try {
    const module = await import("./TaskBoard.tsx");
    return { default: module.TaskBoard };
  } catch {
    // A failed module request can stay cached until refresh. Never reload the
    // page automatically: the user may have attachments in an unsent draft.
    return { default: (props: BoardProps) => <Placeholder {...props} failed /> };
  }
});

export function TaskBoard(props: BoardProps) {
  return <Suspense fallback={<Placeholder page={props.page} onChat={props.onChat} />}>
    <Screen {...props} />
  </Suspense>;
}
