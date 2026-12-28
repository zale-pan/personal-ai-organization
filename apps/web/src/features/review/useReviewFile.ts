import { useEffect, useState } from "react";
import {
  parseReviewDiff, type ReviewDiffLine, type ReviewFile, type ReviewFileResponse, type ReviewSnapshot,
} from "../../../../../packages/contracts/review.ts";
import type { ReviewPageProps } from "./ReviewPage.tsx";

type FullResult =
  | { state: "ready"; file: ReviewFile; lines: ReviewDiffLine[] }
  | { state: "stale" | "unavailable" | "failed"; message: string };

function validate(review: ReviewSnapshot, preview: ReviewFile, data: ReviewFileResponse, recoveryToken?: string): FullResult {
  if (!data || data.id !== review.id || data.kind !== review.kind || data.candidateId !== review.candidateId ||
      data.digest !== review.digest || data.file?.path !== preview.path || data.file.status !== preview.status ||
      data.recoveryToken !== recoveryToken) {
    return { state: "stale", message: "文件与当前审查版本不一致，请刷新审查。" };
  }
  const { file } = data;
  if (recoveryToken && (file.binary || file.truncated || file.unavailableReason)) {
    return { state: "unavailable", message: "无法显示这份文件的完整对比。" };
  }
  if (file.binary || file.truncated || file.unavailableReason) {
    return { state: "unavailable", message: file.binary ? "二进制文件无法整页查看。"
      : file.truncated ? "文件过大，仅显示差异预览。" : "无法读取完整文件，仅显示差异预览。" };
  }
  if (typeof file.diff !== "string" || file.binary !== false || file.truncated !== false) {
    return { state: "failed", message: "完整文件格式异常，仅显示差异预览。" };
  }
  const lines = parseReviewDiff(file.diff);
  if (!lines.some(line => line.oldLine != null || line.newLine != null)) {
    return { state: "unavailable", message: "没有可显示的完整文本，仅显示差异预览。" };
  }
  return { state: "ready", file, lines };
}

// Retain just the selected file in memory. A rejection for the current version
// applies to the entire review, even after the reader selects another file.
export function useReviewFile(review: ReviewSnapshot, preview: ReviewFile | undefined, changesOnly: boolean,
  { viewerRoleId, fetchJson }: Pick<ReviewPageProps, "viewerRoleId" | "fetchJson">, recoveryToken?: string) {
  const [read, setRead] = useState<{ review: ReviewSnapshot; path: string; result: FullResult }>();
  const supported = !!(review.fullFileAvailable && review.digest && preview && viewerRoleId === "owner");
  const sameReview = read?.review === review;
  const stale = sameReview && read.result.state === "stale";
  const result = sameReview && (stale || read.path === preview?.path) ? read.result : undefined;
  const loading = supported && !changesOnly && !result;
  useEffect(() => {
    if (!loading || !preview) return;
    const controller = new AbortController();
    const path = preview.path;
    const params = new URLSearchParams({ viewerRoleId, file: path, digest: review.digest });
    if (recoveryToken) params.set("recoveryToken", recoveryToken);
    const url = "/api/reviews/" + review.kind + "/" + encodeURIComponent(review.id) + "?" + params;
    function finish(result: FullResult) {
      if (!controller.signal.aborted) setRead({ review, path, result });
    }
    void fetchJson<ReviewFileResponse>(url, controller.signal)
      .then(data => finish(validate(review, preview, data, recoveryToken)))
      .catch(error => {
        if ([403, 404, 409, 410].includes(error?.status)) {
          finish({ state: "stale", message: "审查版本已失效或文件无法核对，请刷新审查后再操作。" });
        } else {
          finish({ state: "failed", message: recoveryToken ? "未能加载文件对比。" : "完整文件加载失败，仅显示差异预览。" });
        }
      });
    return () => controller.abort();
  }, [loading, preview, review, viewerRoleId, fetchJson, recoveryToken]);
  return {
    supported, loading, stale,
    complete: !changesOnly && result?.state === "ready" ? result : undefined,
    warning: result && result.state !== "ready" && (stale || !changesOnly) ? result.message : "",
    retry: result?.state === "failed" ? () => setRead(undefined) : undefined,
  };
}
