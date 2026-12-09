import { useState } from "react";
import type { ContextDeliveryProjectionItem } from "../../App.tsx";
import {
  providerStatusLabel,
  type AgentApprovalSummary,
  type AgentSessionSummary,
  type CandidateSummary,
  type CodexStatusSummary,
  type QueueJob,
} from "../GroupSettings.tsx";
import type { TaskFlowGraph } from "../TaskFlow.tsx";

interface ExecutionRole {
  id: string;
  name: string;
  kind: string;
  agentConfig: string;
}

interface ExecutionTask {
  id: string;
  title: string;
}

interface ExecutionRoundNode {
  id: string;
  label: string;
}

interface ExecutionRun {
  id: string;
  state: string;
  exitCode: number | null;
  endReason: string | null;
  materialsCleaned?: true;
  cleanupNote?: string;
}

function queueStateLabel(state: string): string {
  switch (state) {
    case "queued":
      return "排队中";
    case "starting":
      return "启动中";
    case "running":
      return "执行中";
    case "succeeded":
      return "已完成";
    case "failed":
      return "执行失败";
    case "cancelled":
      return "已取消";
    case "interrupted_unknown":
      return "中断未知（需确认）";
    default:
      return state;
  }
}

export interface ExecutionPanelProps {
  isRestoredReadOnly: boolean;
  devMode?: boolean;
  tasks: ExecutionTask[];
  rounds: ExecutionRoundNode[];
  runs?: ExecutionRun[];
  roles?: ExecutionRole[];
  candidates: CandidateSummary[];
  agentSessions?: AgentSessionSummary[];
  agentApprovals?: AgentApprovalSummary[];
  onDecideApproval?: (approval: AgentApprovalSummary, decision: "accept" | "decline" | "cancel") => Promise<void>;
  codexStatus?: CodexStatusSummary | null;
  queue?: QueueJob[];
  queueAcknowledgedIds?: string[];
  graph?: TaskFlowGraph;
  runTask: string;
  onRunTask: (value: string) => void;
  runRound: string;
  onRunRound: (value: string) => void;
  ack: string;
  onAck: (value: string) => void;
  onStartRun: (taskId: string, roundId: string, acknowledge?: string) => Promise<void>;
  onCancelRun: (id: string) => Promise<void>;
  onSelectRun: (id: string) => void;
  queueTask: string;
  onQueueTask: (value: string) => void;
  queueRound: string;
  onQueueRound: (value: string) => void;
  queueBusy: boolean;
  queueStatus: string;
  onEnqueueJob: (taskId: string, roundId: string) => Promise<void>;
  onStartNextQueue: () => Promise<void>;
  onCancelQueueJob: (id: string) => Promise<void>;
  onRecoverQueueJob: (id: string) => Promise<void>;
  onAcknowledgeQueueJob: (id: string) => Promise<void>;
  codexBusy: boolean;
  codexStatusMessage: string;
  onCheckCodex: () => Promise<void>;
  onSubmitCodexTask: (input: {
    taskId: string;
    roundId: string;
    roleId: string;
    candidateId: string;
    sessionId: string | null;
    model: string;
    prompt: string;
  }) => Promise<void>;
  contextDeliveries?: { available: boolean; items: ContextDeliveryProjectionItem[] };
}

export function ExecutionPanel({
  isRestoredReadOnly,
  devMode = false,
  tasks,
  rounds,
  runs,
  roles,
  candidates,
  agentSessions,
  agentApprovals,
  onDecideApproval,
  codexStatus,
  queue,
  queueAcknowledgedIds,
  graph,
  runTask,
  onRunTask,
  runRound,
  onRunRound,
  ack,
  onAck,
  onStartRun,
  onCancelRun,
  onSelectRun,
  queueTask,
  onQueueTask,
  queueRound,
  onQueueRound,
  queueBusy,
  queueStatus,
  onEnqueueJob,
  onStartNextQueue,
  onCancelQueueJob,
  onRecoverQueueJob,
  onAcknowledgeQueueJob,
  codexBusy,
  codexStatusMessage,
  onCheckCodex,
  onSubmitCodexTask,
  contextDeliveries,
}: ExecutionPanelProps) {
  const [codexTask, setCodexTask] = useState("");
  const [codexRound, setCodexRound] = useState("");
  const [codexRole, setCodexRole] = useState("");
  const [codexCandidate, setCodexCandidate] = useState("");
  const [codexSession, setCodexSession] = useState("");
  const [codexModel, setCodexModel] = useState("");
  const [codexPrompt, setCodexPrompt] = useState("");

  const codexRoles = (roles ?? []).filter(
    (role) => role.agentConfig === "codex-app-server" || role.agentConfig === "codex",
  );
  const selectableCodexRoles = codexRoles.length > 0 ? codexRoles : (roles ?? []);
  const activeAgentSessions = (agentSessions ?? []).filter(
    (session) =>
      session.status === "active" &&
      session.nativeAvailable &&
      (!codexRole || session.roleId === codexRole) &&
      (!codexCandidate || session.candidateId === codexCandidate),
  );
  const effectiveCodexModel = codexModel.trim() || codexStatus?.model || "";
  const unknown = runs?.find((run) => run.state === "interrupted_unknown");
  const hasQueuedJob = (queue ?? []).some((job) => job.state === "queued");
  const pendingApprovals = (agentApprovals ?? []).filter((a) => a.state === "pending");

  return (
    <>
      {pendingApprovals.length > 0 && onDecideApproval && (
        <section className="soft-card approval-alert-card" aria-label="待审批操作">
          <div className="row-between">
            <h3>待审批操作</h3>
            <span className="tag warn">{pendingApprovals.length} 项待处理</span>
          </div>
          <ul className="space-resource-list">
            {pendingApprovals.map((approval) => {
              const roleName = roles?.find((r) => r.id === approval.roleId)?.name ?? `成员#${approval.roleId.slice(0, 6)}`;
              const actionLabel =
                approval.kind === "command" ? "执行命令" : approval.kind === "file" ? "写入文件" : "扩展权限";
              return (
                <li key={approval.id} className="space-resource-item">
                  <div className="row-between">
                    <strong>{roleName} · {actionLabel}</strong>
                    <span className="tag warn">待审批</span>
                  </div>
                  {devMode && (
                    <details className="sub-fold">
                      <summary>原始请求</summary>
                      <div className="meta mono" style={{ marginTop: "4px" }}>
                        thread {approval.threadId} · turn {approval.turnId} · attempt {approval.attempt}
                      </div>
                      <div className="meta mono">{JSON.stringify(approval.payload)}</div>
                    </details>
                  )}
                  <div className="button-row btn-row" style={{ marginTop: "6px" }}>
                    {approval.kind !== "permissions" && (
                      <button
                        type="button"
                        className="btn btn-primary btn-xs"
                        disabled={isRestoredReadOnly || codexBusy}
                        onClick={() => void onDecideApproval(approval, "accept")}
                      >
                        允许一次
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-soft btn-xs"
                      disabled={isRestoredReadOnly || codexBusy}
                      onClick={() => void onDecideApproval(approval, "decline")}
                    >
                      {approval.kind === "permissions" ? "拒绝扩权" : "拒绝继续"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger-soft btn-xs"
                      disabled={isRestoredReadOnly || codexBusy}
                      onClick={() => void onDecideApproval(approval, "cancel")}
                    >
                      拒绝并中止
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <section className="soft-card">
        <div className="row-between">
          <h3>执行队列</h3>
          {!devMode && hasQueuedJob && (
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={isRestoredReadOnly || queueBusy}
              onClick={() => void onStartNextQueue()}
            >
              执行下一项
            </button>
          )}
        </div>
        {devMode && (
          <>
            <div className="field-grid">
              <select className="ctrl" aria-label="queue-task" value={queueTask} onChange={(event) => onQueueTask(event.target.value)}>
                <option value="">选择队列任务</option>
                {tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
              </select>
              <select className="ctrl" aria-label="queue-round" value={queueRound} onChange={(event) => onQueueRound(event.target.value)}>
                <option value="">选择队列轮次</option>
                {rounds.map((round) => <option key={round.id} value={round.id}>{round.label}</option>)}
              </select>
            </div>
            <div className="button-row btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={isRestoredReadOnly || queueBusy || !queueTask || !queueRound}
                onClick={() => void onEnqueueJob(queueTask, queueRound)}
              >
                加入执行队列
              </button>
              <button
                type="button"
                className="btn btn-soft"
                disabled={isRestoredReadOnly || queueBusy || !hasQueuedJob}
                onClick={() => void onStartNextQueue()}
              >
                执行下一项
              </button>
            </div>
          </>
        )}
        {queueStatus && <div className="status-box" role="status">{queueStatus}</div>}
        {(queue ?? []).length === 0 ? (
          <div className="meta">暂无执行队列任务</div>
        ) : (
        <ul className="space-resource-list">
          {[...(queue ?? [])]
            .sort((a, b) => {
              const rank = (s: string) =>
                s === "interrupted_unknown" || s === "failed"
                  ? 0
                  : s === "running" || s === "starting" || s === "queued"
                    ? 1
                    : 2;
              return rank(a.state) - rank(b.state) || a.sequence - b.sequence;
            })
            .map((job) => {
              const acked = Boolean(job.unknownAcknowledged || queueAcknowledgedIds?.includes(job.id));
              const taskTitleText = tasks.find((t) => t.id === job.taskId)?.title ?? `任务#${job.taskId.slice(0, 6)}`;
              const roundLabelText = rounds.find((r) => r.id === job.roundId)?.label ?? `轮次#${job.roundId.slice(0, 6)}`;
              const stateTone =
                job.state === "succeeded"
                  ? "ok"
                  : job.state === "failed" || job.state === "interrupted_unknown"
                    ? "err"
                    : job.state === "running" || job.state === "starting"
                      ? "info"
                      : "muted";
              return (
                <li key={job.id} className="space-resource-item" data-testid="queue-job">
                  <div className="row-between">
                    <strong>
                      #{job.sequence} · {taskTitleText} / {roundLabelText}
                    </strong>
                    <span className={`tag ${stateTone}`}>
                      {queueStateLabel(job.state)}
                      {acked ? " · 已确认" : ""}
                    </span>
                  </div>
                  {job.errorMessage && <div className="error" style={{ marginTop: "4px" }}>{job.errorMessage}</div>}
                  {devMode && (
                    <details className="sub-fold">
                      <summary>技术详情</summary>
                      <div className="meta mono" style={{ marginTop: "4px" }}>
                        后端：{job.backend} · taskId：{job.taskId} · roundId：{job.roundId}
                        {job.agentRequestId ? ` · 请求 ID：${job.agentRequestId}` : ""}
                        {job.errorCode ? ` · 错误码：${job.errorCode}` : ""}
                      </div>
                    </details>
                  )}
                  <div className="btn-row" style={{ marginTop: "6px" }}>
                    {job.runId && (
                      <button type="button" className="btn btn-soft" onClick={() => onSelectRun(job.runId!)}>
                        查看运行日志
                      </button>
                    )}
                    {(job.state === "queued" || job.state === "starting" || job.state === "running") && (
                      <button
                        type="button"
                        className="btn btn-danger-soft"
                        disabled={isRestoredReadOnly || queueBusy}
                        onClick={() => void onCancelQueueJob(job.id)}
                      >
                        取消队列任务
                      </button>
                    )}
                    {(job.state === "starting" || job.state === "running") && (
                      <button
                        type="button"
                        className="btn btn-soft"
                        disabled={isRestoredReadOnly || queueBusy}
                        onClick={() => void onRecoverQueueJob(job.id)}
                      >
                        恢复队列任务
                      </button>
                    )}
                    {job.state === "interrupted_unknown" && !acked && (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={isRestoredReadOnly || queueBusy}
                        onClick={() => void onAcknowledgeQueueJob(job.id)}
                      >
                        确认未知结果
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
        </ul>
        )}
      </section>

      {devMode && (
      <details className="soft-card soft-fold">
        <summary>开发者诊断与上下文账本</summary>
        <div className="fold-body">
          <div className="soft-subcard">
            <h4>本地诊断 Run</h4>
            <div className="field-grid">
              <select
                className="ctrl"
                aria-label="run-task"
                disabled={isRestoredReadOnly}
                value={runTask}
                onChange={(event) => {
                  onRunTask(event.target.value);
                  onRunRound("");
                }}
              >
                <option value="">选择任务</option>
                {tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
              </select>
              <select
                className="ctrl"
                aria-label="run-round"
                disabled={isRestoredReadOnly}
                value={runRound}
                onChange={(event) => onRunRound(event.target.value)}
              >
                <option value="">选择 round</option>
                {rounds
                  .filter((round) => graph?.edges.some((edge) => edge.from === runTask && edge.to === round.id))
                  .map((round) => <option key={round.id} value={round.id}>{round.label}</option>)}
              </select>
            </div>
            {unknown && (
              <label>
                <input
                  type="checkbox"
                  disabled={isRestoredReadOnly}
                  aria-label="acknowledge-unknown"
                  checked={Boolean(ack)}
                  onChange={(event) => onAck(event.target.checked ? unknown.id : "")}
                />
                保留未知结果并开始新诊断
              </label>
            )}
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-soft"
                disabled={isRestoredReadOnly}
                onClick={() => {
                  if (runTask && runRound) void onStartRun(runTask, runRound, ack || undefined);
                }}
              >
                启动本地诊断
              </button>
            </div>
            <ul>
              {runs?.map((run) => (
                <li key={run.id}>
                  <button type="button" className="btn btn-soft" onClick={() => onSelectRun(run.id)}>
                    {run.id.slice(0, 8)}
                  </button>{" "}
                  {run.state} · exit {run.exitCode ?? "null"} · {run.endReason ?? "pending"}
                  {run.materialsCleaned ? ` · ${run.cleanupNote ?? "原运行材料已清理"}` : ""}
                  {!["succeeded", "failed", "cancelled", "timed_out"].includes(run.state) && (
                    <button
                      type="button"
                      className="btn btn-danger-soft"
                      disabled={isRestoredReadOnly}
                      onClick={() => void onCancelRun(run.id)}
                    >
                      取消
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>

          <div className="soft-subcard" aria-label="codex-integration">
            <h4>Codex 集成（app-server）与候选工作区</h4>
            <div className="status-box" role="status" aria-label="codex-connection-status">
              <div>
                状态：{providerStatusLabel(codexStatus?.status ?? "unconfigured")}（{codexStatus?.status ?? "unconfigured"}）
                {codexStatus?.running ? " · 运行中" : ""}
              </div>
              <div>
                版本：{codexStatus?.cliVersion ?? "未检测"} · 适配器：{codexStatus?.backendVersion ?? "unconfigured"} · 模型：
                {codexStatus?.model ?? "未设置"}
              </div>
              {codexStatus?.reason && <div className="meta">说明：{codexStatus.reason}</div>}
            </div>
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-soft"
                disabled={isRestoredReadOnly || codexBusy}
                onClick={() => void onCheckCodex()}
              >
                检查 Codex 连接
              </button>
            </div>
            <div className="field-grid">
              <select
                className="ctrl"
                aria-label="codex-task"
                disabled={isRestoredReadOnly}
                value={codexTask}
                onChange={(event) => setCodexTask(event.target.value)}
              >
                <option value="">选择 Codex 任务</option>
                {tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
              </select>
              <select
                className="ctrl"
                aria-label="codex-round"
                disabled={isRestoredReadOnly}
                value={codexRound}
                onChange={(event) => setCodexRound(event.target.value)}
              >
                <option value="">选择 Codex 轮次</option>
                {rounds.map((round) => <option key={round.id} value={round.id}>{round.label}</option>)}
              </select>
              <select
                className="ctrl"
                aria-label="codex-role"
                disabled={isRestoredReadOnly}
                value={codexRole}
                onChange={(event) => {
                  setCodexRole(event.target.value);
                  setCodexSession("");
                }}
              >
                <option value="">选择 Codex 角色</option>
                {selectableCodexRoles.map((role) => (
                  <option key={role.id} value={role.id}>
                    {role.name} ({role.kind} · {role.agentConfig})
                  </option>
                ))}
              </select>
              <select
                className="ctrl"
                aria-label="codex-candidate"
                disabled={isRestoredReadOnly}
                value={codexCandidate}
                onChange={(event) => {
                  setCodexCandidate(event.target.value);
                  setCodexSession("");
                }}
              >
                <option value="">选择候选工作区</option>
                {candidates.map((candidate) => (
                  <option key={candidate.candidateId} value={candidate.candidateId}>
                    {candidate.candidateId.slice(0, 8)} · {candidate.state}
                  </option>
                ))}
              </select>
              <select
                className="ctrl"
                aria-label="codex-session"
                disabled={isRestoredReadOnly}
                value={codexSession}
                onChange={(event) => setCodexSession(event.target.value)}
              >
                <option value="">新建线程（thread/start）</option>
                {activeAgentSessions.map((session) => (
                  <option key={session.id} value={session.id}>
                    继续会话 {session.id.slice(0, 8)} · {session.threadId}
                  </option>
                ))}
              </select>
              <input
                className="ctrl"
                aria-label="codex-model"
                disabled={isRestoredReadOnly}
                value={codexModel}
                onChange={(event) => setCodexModel(event.target.value)}
                placeholder={codexStatus?.model ? `模型（默认 ${codexStatus.model}）` : "模型名称"}
              />
            </div>
            <textarea
              className="ctrl"
              aria-label="codex-prompt"
              disabled={isRestoredReadOnly}
              value={codexPrompt}
              onChange={(event) => setCodexPrompt(event.target.value)}
              placeholder="输入 Codex 任务提示词"
              rows={2}
            />
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={isRestoredReadOnly || codexBusy}
                onClick={() =>
                  void onSubmitCodexTask({
                    taskId: codexTask,
                    roundId: codexRound,
                    roleId: codexRole,
                    candidateId: codexCandidate,
                    sessionId: codexSession || null,
                    model: effectiveCodexModel,
                    prompt: codexPrompt,
                  }).then(() => setCodexPrompt(""))
                }
              >
                提交 Codex 任务
              </button>
              <button
                type="button"
                className="btn btn-soft"
                disabled={isRestoredReadOnly || codexBusy || !hasQueuedJob}
                onClick={() => void onStartNextQueue()}
              >
                启动 Codex 下一项
              </button>
            </div>
            {codexStatusMessage && <p role="status" className="meta">{codexStatusMessage}</p>}
          </div>

          <div className="soft-subcard" aria-label="上下文交付投影" data-testid="context-deliveries-panel">
            <h4>上下文交付与会话重建</h4>
            {contextDeliveries && !contextDeliveries.available ? (
              <p className="meta">当前旧库不含上下文交付账本（unavailable）。</p>
            ) : (contextDeliveries?.items ?? []).length === 0 ? (
              <p className="meta">尚无上下文交付记录。</p>
            ) : (
              <ul className="space-resource-list">
                {(contextDeliveries?.items ?? []).map((item) => (
                  <li key={item.id} className="space-resource-item" data-testid={`context-delivery-${item.id}`}>
                    <div className="btn-row">
                      <span className="tag info">{item.mode}</span>
                      <span
                        className={`tag ${
                          item.state === "acknowledged"
                            ? "ok"
                            : item.state === "unknown" || item.state === "rebuild_required"
                              ? "warn"
                              : item.state === "failed"
                                ? "err"
                                : "muted"
                        }`}
                      >
                        {item.state}
                      </span>
                      <span className="meta">
                        contextBytes: {item.contextBytes} · promptBytes: {item.promptBytes ?? "未发送"}
                      </span>
                    </div>
                    <div className="meta">
                      角色 {item.roleId.slice(0, 8)} · 用途 {item.purpose} · 后端 {item.backend} · 会话{" "}
                      {item.sessionId ? item.sessionId.slice(0, 8) : "待绑定"}
                      {item.rebuildReason ? ` · 重建原因: ${item.rebuildReason}` : ""}
                    </div>
                    {item.sources.length > 0 && (
                      <div className="meta">
                        来源：
                        {item.sources
                          .map(
                            (s) =>
                              `${s.kind}:${s.id.slice(0, 8)} v${s.version}(${s.effectiveStatus}/${s.changeType} ${s.segmentStart}-${s.segmentEnd}/${s.totalBytes}B${s.complete ? "" : " 未完"})`,
                          )
                          .join("；")}
                      </div>
                    )}
                    {item.omissions.length > 0 && (
                      <div className="meta">
                        遗漏：{item.omissions.map((o) => `${o.id ? `${o.kind}:${o.id.slice(0, 8)} ` : ""}${o.reason}`).join("；")}
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </details>
      )}
    </>
  );
}
