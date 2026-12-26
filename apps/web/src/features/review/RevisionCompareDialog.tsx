import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  parseReviewDiff, type ReviewDiffLine, type ReviewFile, type ReviewFollowUp, type ReviewFollowUpComment,
  type ReviewRevisionResponse, type ReviewSnapshot,
} from "../../../../../packages/contracts/review.ts";
import { CloseIcon } from "../../components/Icons.tsx";
import { ReviewDiff } from "./ReviewDiff.tsx";
import { PreviousComment } from "./ReviewEvidence.tsx";
import type { ReviewPageProps } from "./ReviewPage.tsx";

type Result = { message: string } | { file: ReviewFile; lines: ReviewDiffLine[]; hint?: string };
const unavailable = "文件已清理或版本已变化，无法对比。请刷新审查。";

function validate(data: ReviewRevisionResponse, review: ReviewSnapshot, source: ReviewFollowUp, path: string): Result {
  if (!data || data.kind !== review.kind || data.id !== review.id || data.candidateId !== review.candidateId ||
      data.digest !== review.digest || data.file?.path !== path || data.previous?.kind !== source.kind ||
      data.previous.id !== source.id || data.previous.candidateId !== source.candidateId ||
      data.previous.digest !== source.digest || data.previous.requestId !== source.requestId) return { message: unavailable };
  const { file } = data;
  if (file.binary) return { message: "二进制文件无法对比文本。" };
  if (file.truncated) return { message: "文件过大，无法完整对比两版内容。" };
  if (file.unavailableReason || typeof file.diff !== "string") return { message: unavailable };
  if (data.unchanged) return { message: file.status === "deleted" ? "两版都删除了这个文件。" : "两版文件内容相同。" };
  const lines = parseReviewDiff(file.diff);
  if (!lines.some(line => line.kind === "add" || line.kind === "delete")) {
    if (file.status === "added") return { message: "返修后新增了空文件。" };
    if (file.status === "deleted") return { message: "返修后删除了空文件。" };
    return { file, lines, hint: "两版仅换行符不同。" };
  }
  return { file, lines };
}

export function RevisionCompareDialog({ review, source, note, fetchJson, onClose }: {
  review: ReviewSnapshot;
  source: ReviewFollowUp;
  note: ReviewFollowUpComment;
  fetchJson: ReviewPageProps["fetchJson"];
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const positions = useRef(new Map<string, number>());
  const [result, setResult] = useState<Result>();
  const [narrow, setNarrow] = useState(false);
  const [split, setSplit] = useState(true);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    const resize = () => setNarrow(node.clientWidth < 690);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => { observer.disconnect(); node.close(); };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({
      viewerRoleId: "owner", file: note.path, digest: review.digest,
      previousDigest: source.digest, feedbackId: source.requestId,
    });
    const url = "/api/reviews/round/" + encodeURIComponent(review.id) + "?" + params;
    void fetchJson<ReviewRevisionResponse>(url, controller.signal).then(data => {
      if (!controller.signal.aborted) setResult(validate(data, review, source, note.path));
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ message: error?.status === 403 ? "无权查看该文件。"
        : [404, 409, 410].includes(error?.status) ? unavailable : "加载失败，请关闭后重试。" });
    });
    return () => controller.abort();
  }, [review, source, note.path, fetchJson]);

  return <dialog ref={dialog} className="rv-dialog rv-revision" aria-label="返修前后"
    onCancel={event => { event.preventDefault(); onClose(); }}>
    <div className="rv-row">
      <h3>返修前后</h3>
      <button type="button" className="btn btn-ghost" aria-label="关闭返修对比" onClick={onClose}><CloseIcon /></button>
    </div>
    <PreviousComment note={note} />
    {!result || "message" in result ? <div className="rv-revision-message" role="status">
      <code>{note.path}</code>
      <p>{result?.message ?? "正在对比两版文件…"}</p>
    </div> : <>
      {result.hint && <p role="status">{result.hint}</p>}
      <ReviewDiff revision full split={split && !narrow} file={result.file} lines={result.lines}
        positions={positions.current} enabled={false} locked comments={[]} acceptance={[]}
        onComments={() => {}} choosing={false} onChoice={() => {}}
        controls={!narrow && <div className="rv-views" role="group" aria-label="返修对比视图">
          <button type="button" aria-pressed={split} onClick={() => setSplit(true)}>并排</button>
          <button type="button" aria-pressed={!split} onClick={() => setSplit(false)}>单栏</button>
        </div>} />
    </>}
  </dialog>;
}
