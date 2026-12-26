import type { SpaceEntry, SpaceExecutionResult, SpaceSnapshot } from "../GroupSettings.tsx";

export function formatReadableBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return "未测量";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// Only the server can check the lifecycle, references and summary for an entry.
export function spaceCandidates(snapshot: SpaceSnapshot): SpaceEntry[] {
  const ids = new Set(snapshot.cleanupCandidateIds);
  return snapshot.entries.filter(entry => entry.presence === "present" && ids.has(entry.resourceId));
}

export function summarizeSpace(snapshot: SpaceSnapshot, count: number): string {
  const entries = snapshot.entries.filter(entry => entry.presence !== "cleaned");
  const missing = entries.filter(entry => entry.presence === "missing").length;
  const retained = entries.length - missing - count;
  const parts = [`已登记文件 ${formatReadableBytes(snapshot.totals.registeredPathBytes)}`];
  parts.push(count ? `预计可清理 ${count} 项` : "暂无可清理缓存");
  if (count > 100) parts.push("每次最多 100 项");
  if (retained) parts.push(`暂保留 ${retained} 项`);
  if (missing) parts.push(`文件缺失 ${missing} 项`);
  return parts.join(" · ");
}

export function cleanupResult(result: SpaceExecutionResult, requested: number): string {
  const cleaned = result.cleanedResourceIds.length;
  const remaining = Math.max(result.remaining.length, requested - cleaned);
  const done = `已清理 ${cleaned} 项（${formatReadableBytes(result.cost.logicalDeletedBytes)}）`;
  if (result.status !== "cleaned") {
    return `${done}，${remaining ? `还有 ${remaining} 项未完成，` : ""}请稍后继续清理。`;
  }
  return remaining ? `${done}，另有 ${remaining} 项已保留。` : done;
}
