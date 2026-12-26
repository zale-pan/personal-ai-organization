import { useEffect } from "react";
import { isDesktopPlatform, pickNativeDirectory } from "../../platform.ts";
import { developmentClosureLabel, developmentStateLabel, type DevelopmentRoundSummary } from "../DevelopmentRound.tsx";
import type {
  BackupRestoreLocator,
  PersistedSpaceOperation,
  SpaceExecutionResult,
  SpacePlan,
  SpaceRecoveryState,
  SpaceSnapshot,
} from "../GroupSettings.tsx";
import { FolderIcon, RefreshIcon } from "../Icons.tsx";
import { canArchiveRetry, retryChildren } from "../roundProgress.ts";
import type { TaskFlowGraph } from "../TaskFlow.tsx";
import { formatReadableBytes, spaceCandidates, summarizeSpace } from "./spaceSummary.ts";

function resourcePresenceLabel(presence: string): string {
  switch (presence) {
    case "present":
      return "保留中";
    case "cleaned":
      return "已清理";
    case "missing":
      return "文件缺失";
    default:
      return presence;
  }
}

export interface StorageBackupPanelProps {
  isRestoredReadOnly: boolean;
  devMode?: boolean;
  workspaceRoot?: string;
  viewer: string;
  collabBusy: boolean;
  developmentRounds: DevelopmentRoundSummary[];
  graph?: TaskFlowGraph;
  spaceOperations?: PersistedSpaceOperation[];
  restoreSourceRoot?: string | null;
  locator: BackupRestoreLocator;
  onLocatorChange: (patch: Partial<BackupRestoreLocator>) => void;
  backupBusy: boolean;
  backupStatus: string;
  restoreStatus: string;
  onCreateBackup: (destinationOverride?: string) => Promise<void>;
  onCreateNewBackup: (destinationOverride?: string) => Promise<void>;
  onVerifyBackup: () => Promise<void>;
  onRecoverBackup: () => Promise<void>;
  onCreateRestore: () => Promise<void>;
  onRecoverRestore: () => Promise<void>;
  onOpenRestored: () => Promise<void>;
  onReturnOriginal: () => Promise<void>;
  spaceSnapshot: SpaceSnapshot | null;
  spaceSelectedIds: string[];
  onToggleSpaceResource: (resourceId: string) => void;
  spacePlan: SpacePlan | null;
  spaceResult: SpaceExecutionResult | null;
  spaceStatus: string;
  spaceBusy: boolean;
  spaceRecovery: SpaceRecoveryState;
  selectedRecoveryOpId: string;
  onSelectRecoveryOp: (operationId: string) => void;
  onRefreshSpace: () => Promise<void>;
  onReleaseConsumer: (resourceId: string, consumerId: string, expectedLifecycleVersion: number) => Promise<void>;
  onPlanSpaceCleanup: () => Promise<void>;
  onExecuteSpaceCleanup: () => Promise<void>;
  onRecoverSpaceCleanup: () => Promise<void>;
  onOneClickSpaceCleanup?: () => Promise<void>;
  onCloseDevelopmentRound?: (round: DevelopmentRoundSummary) => Promise<void>;
  onRecoverDevelopmentRoundClosure?: (round: DevelopmentRoundSummary) => Promise<void>;
}

export function StorageBackupPanel({
  isRestoredReadOnly,
  devMode = false,
  workspaceRoot = "",
  viewer,
  collabBusy,
  developmentRounds,
  graph,
  spaceOperations,
  restoreSourceRoot,
  locator,
  onLocatorChange,
  backupBusy,
  backupStatus,
  restoreStatus,
  onCreateBackup,
  onCreateNewBackup,
  onVerifyBackup,
  onRecoverBackup,
  onCreateRestore,
  onRecoverRestore,
  onOpenRestored,
  onReturnOriginal,
  spaceSnapshot,
  spaceSelectedIds,
  onToggleSpaceResource,
  spacePlan,
  spaceResult,
  spaceStatus,
  spaceBusy,
  spaceRecovery,
  selectedRecoveryOpId,
  onSelectRecoveryOp,
  onRefreshSpace,
  onReleaseConsumer,
  onPlanSpaceCleanup,
  onExecuteSpaceCleanup,
  onRecoverSpaceCleanup,
  onOneClickSpaceCleanup,
  onCloseDevelopmentRound,
  onRecoverDevelopmentRoundClosure,
}: StorageBackupPanelProps) {
  const desktop = isDesktopPlatform();
  const originalRootAvailable = Boolean(restoreSourceRoot || locator.originalRoot);
  const restoredTargetAvailable = Boolean(locator.lastRestoredTarget || locator.restoreTarget.trim());
  const normalizedWorkspaceRoot = (workspaceRoot || locator.originalRoot || "").trim().replace(/[\\/]+$/, "");
  const defaultBackupDestination = normalizedWorkspaceRoot ? `${normalizedWorkspaceRoot}-backups` : "";

  useEffect(() => {
    if (!devMode && !spaceSnapshot && !spaceBusy) {
      void onRefreshSpace();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [devMode]);

  const cleanableCount = spaceSnapshot ? spaceCandidates(spaceSnapshot).length : 0;
  const children = retryChildren(developmentRounds);
  const canResume = !!spaceRecovery.activeLocator && !spaceRecovery.malformedError && !spaceRecovery.requiresSelection;

  const handleCreateBackupClick = (isNew: boolean) => {
    const explicit = locator.backupDestination.trim();
    const targetDest = explicit || defaultBackupDestination;
    if (!explicit && targetDest) {
      onLocatorChange({ backupDestination: targetDest });
    }
    if (isNew) {
      void onCreateNewBackup(targetDest || undefined);
    } else {
      void onCreateBackup(targetDest || undefined);
    }
  };

  const handlePickNativePath = async (purpose: "backup" | "restore") => {
    const picked = await pickNativeDirectory(purpose);
    if (picked.ok && !picked.cancelled && picked.path) {
      if (purpose === "backup") {
        onLocatorChange({ backupDestination: picked.path });
      } else {
        onLocatorChange({ restoreTarget: picked.path });
      }
    }
  };

  return (
    <>
      {!devMode ? (
        <section className="soft-card space-simple-card" aria-label="space-cleanup-simple">
          <div className="row-between">
            <h3>存储空间</h3>
            <button
              type="button"
              className="btn btn-ghost icon-only"
              aria-label="刷新空间统计"
              title="刷新空间统计"
              disabled={spaceBusy}
              onClick={() => void onRefreshSpace()}
            >
              <RefreshIcon size={14} />
            </button>
          </div>
          <div className="space-simple-row">
            <span className="space-simple-summary">
              {!spaceSnapshot
                ? (spaceBusy ? "正在统计空间占用…" : "请刷新空间统计")
                : summarizeSpace(spaceSnapshot, cleanableCount)}
            </span>
            <button
              type="button"
              className="btn btn-soft btn-xs"
              disabled={isRestoredReadOnly || spaceBusy || (!canResume && !cleanableCount)}
              onClick={() => canResume ? void onRecoverSpaceCleanup() : void onOneClickSpaceCleanup?.()}
            >
              {canResume ? "继续清理" : "一键清理缓存"}
            </button>
          </div>
          {spaceStatus && (
            <div className="status-box" role="status">
              {spaceStatus}
            </div>
          )}
        </section>
      ) : (
      <details className="soft-card soft-fold">
        <summary>存储空间与清理</summary>
        <div className="fold-body">
          <section className="soft-subcard">
            <h3>空间管理</h3>
            {developmentRounds.length > 0 && (
              <div className="dev-closure-overview" aria-label="轮次收尾与清理状态">
                <h4>开发轮次收尾</h4>
                <ul className="space-resource-list">
                  {developmentRounds.map((dr) => {
                    const detail = graph?.roundDetails?.[dr.id] ?? graph?.roundDetails?.[dr.roundId];
                    const cleanupState = (detail as { cleanupStatus?: string } | undefined)?.cleanupStatus ?? "none";
                    const closure = dr.closure;
                    const historical = children.has(dr.id) || !!dr.supersededByPlanId;
                    const closable = !children.has(dr.id) || canArchiveRetry(dr.id, children);
                    const canClose =
                      closable && !closure?.operationId && Boolean(onCloseDevelopmentRound) &&
                      ["applied", "failed", "unknown", "verified", "apply_conflict"].includes(dr.state) &&
                      closure?.status !== "complete";
                    const canRecover =
                      closable && Boolean(onRecoverDevelopmentRoundClosure) &&
                      Boolean(closure?.operationId) &&
                      closure?.status !== "complete";
                    return (
                      <li key={dr.id} className="space-resource-item" data-testid={`settings-round-closure-${dr.id}`}>
                        <div className="row-between">
                          <strong>轮次 {dr.id.slice(0, 8)}</strong>
                          <span className="tag muted">{developmentStateLabel(dr.state)}</span>
                        </div>
                        <div className="meta">
                          收尾：{developmentClosureLabel(closure)} · 清理：{cleanupState === "cleaned" ? "已清理" : "未清理"}
                        </div>
                        {closure?.lastError && (
                          <div className="error" role="alert">
                            收尾阻塞错误（{closure.lastError.code}）：{closure.lastError.message}
                          </div>
                        )}
                        {closure && closure.blockedResources.length > 0 && (
                          <div className="meta">
                            阻塞资源：{closure.blockedResources.map((b) => `${b.path} (${b.reason})`).join("；")}
                          </div>
                        )}
                        <div className="button-row btn-row">
                          {canClose && (
                            <button
                              type="button"
                              className="btn btn-primary"
                              disabled={isRestoredReadOnly || collabBusy || viewer !== "owner"}
                              onClick={() => void onCloseDevelopmentRound!(dr)}
                            >
                              {historical ? "归档历史记录" : "收尾关轮"} {dr.id.slice(0, 8)}
                            </button>
                          )}
                          {canRecover && (
                            <button
                              type="button"
                              className="btn btn-soft secondary-btn"
                              disabled={isRestoredReadOnly || collabBusy || viewer !== "owner"}
                              onClick={() => void onRecoverDevelopmentRoundClosure!(dr)}
                            >
                              {historical ? "继续归档" : "恢复收尾"} {dr.id.slice(0, 8)}
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            <div className="button-row btn-row">
              <button type="button" className="btn btn-soft" disabled={spaceBusy} onClick={() => void onRefreshSpace()}>
                刷新空间统计
              </button>
            </div>
            {spaceSnapshot && (
              <div className="space-totals-grid">
                <div className="trio-cell">
                  <span className="trio-label">已登记逻辑容量</span>
                  <span className="trio-val">{formatReadableBytes(spaceSnapshot.totals.registeredPathBytes)}</span>
                </div>
                <div className="trio-cell">
                  <span className="trio-label">引用容量</span>
                  <span className="trio-val">{formatReadableBytes(spaceSnapshot.totals.logicalReferencedBytes)}</span>
                </div>
                <div className="trio-cell">
                  <span className="trio-label">实际磁盘占用</span>
                  <span className="trio-val">{formatReadableBytes(spaceSnapshot.totals.allocatedBytes)}</span>
                </div>
              </div>
            )}
            {devMode && spaceSnapshot && (
              <details className="sub-fold">
                <summary>技术详情（精确字节）</summary>
                <div className="meta mono" style={{ marginTop: "4px" }}>
                  逻辑字节：{spaceSnapshot.totals.registeredPathBytes} B · 引用字节：
                  {spaceSnapshot.totals.logicalReferencedBytes} B · 实际占用：
                  {spaceSnapshot.totals.allocatedBytes !== null ? `${spaceSnapshot.totals.allocatedBytes} B` : "未测量"}
                </div>
              </details>
            )}
            <ul className="space-resource-list">
              {(spaceSnapshot?.entries ?? []).map((entry) => (
                <li key={entry.resourceId} className="space-resource-item">
                  <label className="space-check-label">
                    <input
                      type="checkbox"
                      aria-label={`清理资源 ${entry.resourceId}`}
                      disabled={isRestoredReadOnly || spaceBusy || entry.presence === "cleaned"}
                      checked={spaceSelectedIds.includes(entry.resourceId)}
                      onChange={() => onToggleSpaceResource(entry.resourceId)}
                    />
                    <span>{entry.path}</span>
                  </label>
                  <div className="meta">
                    {resourcePresenceLabel(entry.presence)} · {formatReadableBytes(entry.logicalBytes)}
                  </div>
                  {devMode && (
                    <details className="sub-fold">
                      <summary>技术详情</summary>
                      <div className="meta mono" style={{ marginTop: "4px" }}>
                        ID：{entry.resourceId} · 类型：{entry.kind} · presence：{entry.presence} · 精确大小：
                        {entry.logicalBytes !== null ? `${entry.logicalBytes} bytes` : "未测量"} · 状态原因：
                        {entry.reasons.join(", ") || "ready"}
                      </div>
                    </details>
                  )}
                  {entry.consumers.filter((c) => c.state === "active").length > 0 && (
                    <div className="button-row btn-row" style={{ marginTop: "6px" }}>
                      {entry.consumers
                        .filter((c) => c.state === "active")
                        .map((consumer) => (
                          <button
                            key={consumer.consumerId}
                            type="button"
                            className="btn btn-soft secondary-btn"
                            disabled={isRestoredReadOnly || spaceBusy}
                            onClick={() =>
                              void onReleaseConsumer(
                                entry.resourceId,
                                consumer.consumerId,
                                spaceSnapshot?.roundVersions?.[consumer.roundId] ?? 1,
                              )
                            }
                          >
                            释放引用 {consumer.consumerId}
                          </button>
                        ))}
                    </div>
                  )}
                </li>
              ))}
            </ul>
            <div className="button-row btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={isRestoredReadOnly || spaceBusy || spaceSelectedIds.length === 0}
                onClick={() => void onPlanSpaceCleanup()}
              >
                生成清理计划
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={isRestoredReadOnly || spaceBusy || !spacePlan || spacePlan.status !== "ready"}
                onClick={() => void onExecuteSpaceCleanup()}
              >
                确认清理
              </button>
              <button
                type="button"
                className="btn btn-soft secondary-btn"
                disabled={isRestoredReadOnly || spaceBusy || !spaceRecovery.activeLocator || Boolean(spaceRecovery.malformedError)}
                onClick={() => void onRecoverSpaceCleanup()}
              >
                继续清理
              </button>
            </div>
            {spaceRecovery.requiresSelection && (
              <div className="field-row">
                <label className="field-label">
                  选择待续清理操作
                  <select
                    className="ctrl"
                    aria-label="recovery-operation-select"
                    disabled={isRestoredReadOnly || spaceBusy}
                    value={selectedRecoveryOpId}
                    onChange={(event) => onSelectRecoveryOp(event.target.value)}
                  >
                    <option value="">请选择待续清理操作</option>
                    {spaceRecovery.validOps.map((op) => (
                      <option key={op.operationId} value={op.operationId}>
                        {op.operationId} ({op.status} · {op.planId})
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
            <div className="status-box space-result-region" role="region" aria-label="空间管理结果">
              {spaceRecovery.malformedError && <p role="alert" className="error">{spaceRecovery.malformedError}</p>}
              <div>{spaceStatus || "尚无空间操作记录。"}</div>
              {spaceRecovery.activeLocator && !spaceResult && (
                <div>
                  可续清理操作：{spaceRecovery.activeLocator.operationId}（状态 {spaceRecovery.activeLocator.status} · 计划{" "}
                  {spaceRecovery.activeLocator.planId}）
                </div>
              )}
              {spacePlan && (
                <div>
                  计划 {spacePlan.planId}：{spacePlan.status} · 预计可释放{" "}
                  {formatReadableBytes(spacePlan.cost.logicalReclaimableBytes)}（{spacePlan.cost.logicalReclaimableBytes} bytes）
                  {spacePlan.blocked.length > 0 && (
                    <div>阻塞：{spacePlan.blocked.map((b) => `${b.resourceId}(${b.reasons.join("/")})`).join("；")}</div>
                  )}
                </div>
              )}
              {spaceResult ? (
                <div>
                  执行结果：{spaceResult.status} · 已清理 {spaceResult.cleanedResourceIds.length} 项 · 已释放{" "}
                  {formatReadableBytes(spaceResult.cost.logicalDeletedBytes)}（{spaceResult.cost.logicalDeletedBytes} bytes）
                  {spaceResult.remaining.length > 0 && (
                    <div>待续清理：{spaceResult.remaining.map((r) => `${r.resourceId}(${r.nextTrigger})`).join("；")}</div>
                  )}
                </div>
              ) : (
                (spaceOperations ?? []).map((op) => (
                  <div key={op.operationId}>
                    操作 {op.operationId}：{op.status === "cleaned" ? "已清理" : op.status} · 已清理 {op.cleanedResourceIds.length} 项
                    {op.remaining.length > 0 && (
                      <div>待续清理：{op.remaining.map((r) => `${r.resourceId}(${r.nextTrigger})`).join("；")}</div>
                    )}
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      </details>
      )}
      <section className="soft-card">
        <h3>备份与恢复</h3>
        <div className="backup-restore-grid">
          <details className="sub-fold">
            <summary>备份选项</summary>
            <label className="field-label">
              附加项目文件（每行一条，可选）
              <textarea
                className="ctrl"
                aria-label="backup-include-paths"
                rows={2}
                disabled={isRestoredReadOnly || backupBusy}
                value={locator.backupIncludePaths}
                onChange={(event) => onLocatorChange({ backupIncludePaths: event.target.value })}
                placeholder="例如 docs/guide.md"
              />
            </label>
          </details>
          <label className="field-label">
            保存到
            <div className="input-group">
              <input
                className="ctrl"
                aria-label="backup-destination"
                disabled={isRestoredReadOnly || backupBusy}
                value={locator.backupDestination}
                onChange={(event) => onLocatorChange({ backupDestination: event.target.value })}
                placeholder="留空将自动保存到项目同级备份目录"
              />
              {desktop && (
                <button
                  type="button"
                  className="btn btn-soft input-group-btn"
                  disabled={isRestoredReadOnly || backupBusy}
                  onClick={() => void handlePickNativePath("backup")}
                >
                  <FolderIcon size={14} />
                  <span>选择文件夹</span>
                </button>
              )}
            </div>
          </label>
          <div className="button-row btn-row">
            <button
              type="button"
              className="btn btn-primary"
              disabled={isRestoredReadOnly || backupBusy}
              onClick={() => handleCreateBackupClick(false)}
            >
              创建备份
            </button>
            {Boolean(locator.completedBackupOperationId && locator.completedBackupOperationId === locator.backupOperationId) && (
              <button
                type="button"
                className="btn btn-soft secondary-btn"
                disabled={isRestoredReadOnly || backupBusy}
                onClick={() => handleCreateBackupClick(true)}
              >
                创建新备份
              </button>
            )}
            {Boolean(locator.backupRecoveryRequired) && (
              <button
                type="button"
                className="btn btn-soft secondary-btn"
                disabled={isRestoredReadOnly || backupBusy}
                onClick={() => void onRecoverBackup()}
              >
                继续备份
              </button>
            )}
          </div>
          {backupStatus && <div className="status-box" role="status">{backupStatus}</div>}

          <label className="field-label">
            恢复位置（新文件夹）
            <div className="input-group">
              <input
                className="ctrl"
                aria-label="restore-target"
                disabled={isRestoredReadOnly || backupBusy}
                value={locator.restoreTarget}
                onChange={(event) => onLocatorChange({ restoreTarget: event.target.value })}
                placeholder="恢复目标新目录绝对路径"
              />
              {desktop && (
                <button
                  type="button"
                  className="btn btn-soft input-group-btn"
                  disabled={isRestoredReadOnly || backupBusy}
                  onClick={() => void handlePickNativePath("restore")}
                >
                  <FolderIcon size={14} />
                  <span>选择文件夹</span>
                </button>
              )}
            </div>
          </label>
          <div className="button-row btn-row">
            <button
              type="button"
              className="btn btn-soft"
              disabled={isRestoredReadOnly || backupBusy}
              onClick={() => void onCreateRestore()}
            >
              恢复到新目录
            </button>
            {Boolean(locator.restoreRecoveryRequired) && (
              <button
                type="button"
                className="btn btn-soft secondary-btn"
                disabled={isRestoredReadOnly || backupBusy}
                onClick={() => void onRecoverRestore()}
              >
                继续恢复
              </button>
            )}
            {Boolean(locator.lastRestoredTarget) && !isRestoredReadOnly && (
              <button
                type="button"
                className="btn btn-primary"
                disabled={isRestoredReadOnly || backupBusy || !restoredTargetAvailable}
                onClick={() => void onOpenRestored()}
              >
                打开恢复副本
              </button>
            )}
            {isRestoredReadOnly && (
              <button
                type="button"
                className="btn btn-soft secondary-btn"
                disabled={!isRestoredReadOnly || backupBusy || !originalRootAvailable}
                onClick={() => void onReturnOriginal()}
              >
                返回原工作区
              </button>
            )}
          </div>
          {restoreStatus && <div className="status-box" role="status">{restoreStatus}</div>}

          <details
            className="sub-fold"
            open={Boolean(
              backupStatus.includes("失败") ||
                backupStatus.includes("错误") ||
                restoreStatus.includes("失败") ||
                restoreStatus.includes("错误"),
            )}
          >
            <summary>高级恢复选项</summary>
            <div className="fold-body">
              <div className="btn-row">
                {!locator.backupRecoveryRequired && (
                  <button
                    type="button"
                    className="btn btn-soft"
                    disabled={backupBusy || isRestoredReadOnly}
                    onClick={() => void onRecoverBackup()}
                  >
                    检查并续传备份
                  </button>
                )}
                {!locator.restoreRecoveryRequired && (
                  <button
                    type="button"
                    className="btn btn-soft"
                    disabled={backupBusy || isRestoredReadOnly}
                    onClick={() => void onRecoverRestore()}
                  >
                    检查并继续恢复
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-soft secondary-btn"
                  disabled={backupBusy}
                  onClick={() => void onVerifyBackup()}
                >
                  校验备份
                </button>
              </div>
              <label className="field-label">
                已生成备份目录（绝对路径）
                <input
                  className="ctrl"
                  aria-label="backup-path"
                  disabled={backupBusy}
                  value={locator.backupPath}
                  onChange={(event) => onLocatorChange({ backupPath: event.target.value })}
                  placeholder="backup-... 完整路径"
                />
              </label>
              <label className="field-label">
                Manifest SHA-256
                <input
                  className="ctrl"
                  aria-label="backup-manifest-hash"
                  disabled={backupBusy}
                  value={locator.backupManifestHash}
                  onChange={(event) => onLocatorChange({ backupManifestHash: event.target.value })}
                  placeholder="64 位小写 hex"
                />
              </label>
              <label className="field-label">
                恢复操作 ID
                <input
                  className="ctrl"
                  aria-label="restore-operation-id"
                  disabled={isRestoredReadOnly || backupBusy}
                  value={locator.restoreOperationId}
                  onChange={(event) => onLocatorChange({ restoreOperationId: event.target.value })}
                  placeholder="restore operation id"
                />
              </label>
            </div>
          </details>
        </div>
      </section>
    </>
  );
}
