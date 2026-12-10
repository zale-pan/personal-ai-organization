import { useEffect, useMemo, useRef, useState } from "react";

export interface TaskFlowNode {
  id: string;
  label: string;
  kind: "task" | "round" | string;
  state?: string;
  synthetic?: boolean;
  taskId?: string;
}

export interface TaskFlowEdge {
  from: string;
  to: string;
  kind?: "contains" | "depends_on" | "evidence" | string;
}

export interface RoundSummaryRef {
  available: boolean;
  status: "available" | "missing" | "tampered" | "identity_mismatch" | "unauthorized";
  version: number | null;
  result: string | null;
  contentHash: string | null;
  reason: string | null;
  verifiedBody?: boolean;
}

export interface RoundEvidenceRef {
  id: string;
  kind: "summary" | "report" | "resource";
  label: string;
  status: "available" | "retired" | "missing" | "tampered" | "identity_mismatch" | "active";
  verdict?: string | null;
  note: string;
  consumers?: Array<{
    consumerId: string;
    taskId: string;
    roundId: string;
    reason: string;
    releaseCondition: string;
    nextTrigger: string;
    state: "active" | "released";
  }>;
}

export interface RoundProjectionDetail {
  roundId: string;
  taskId: string;
  title: string;
  state: string;
  verdict: string;
  verdictSource: string;
  summaryRef: RoundSummaryRef;
  evidenceRefs: RoundEvidenceRef[];
  runs: Array<{ id: string; state: string; exitCode: number | null; endReason: string | null }>;
  modelApiUsage: { openai: number; deepseek: number; source: string } | null;
  developmentRoundId?: string | null;
  developmentRoundState?: string | null;
}

export interface TaskFlowGraph {
  nodes: TaskFlowNode[];
  edges: TaskFlowEdge[];
  revision?: string;
  roundDetails?: Record<string, RoundProjectionDetail>;
  messageBindings?: Record<string, { taskId: string; roundId: string; source: string }>;
}

export interface LoadedRoundSummary {
  roundId: string;
  version: number;
  result: string;
  markdown: string;
  verifiedBody?: boolean;
}

interface TaskFlowProps {
  projectId: string;
  viewer: string;
  graph?: TaskFlowGraph;
  selectedTaskId: string;
  selectedRoundId: string;
  onSelectTask: (taskId: string) => void;
  onSelectRound: (roundId: string) => void;
  onFetchRoundSummary: (roundId: string) => Promise<LoadedRoundSummary>;
}

function verdictLabel(verdict: string): string {
  switch (verdict) {
    case "verified":
      return "已验证";
    case "failed":
      return "未通过";
    case "deferred":
      return "暂缓";
    case "unknown":
      return "未知";
    case "draft":
      return "草稿";
    default:
      return verdict;
  }
}

function taskStateLabel(state?: string): string {
  switch (state) {
    case "draft":
      return "草稿";
    case "active":
    case "running":
      return "进行中";
    case "completed":
    case "done":
      return "已完成";
    case "failed":
      return "失败";
    case "blocked":
      return "已阻断";
    default:
      return state ?? "草稿";
  }
}

export function TaskFlow({
  projectId,
  viewer,
  graph,
  selectedTaskId,
  selectedRoundId,
  onSelectTask,
  onSelectRound,
  onFetchRoundSummary,
}: TaskFlowProps) {
  const [summaryOpenRoundId, setSummaryOpenRoundId] = useState("");
  const [summaryState, setSummaryState] = useState<{
    loading: boolean;
    data: LoadedRoundSummary | null;
    error: string;
    viewer: string;
    projectId: string;
  }>({ loading: false, data: null, error: "", viewer, projectId });
  const [notice, setNotice] = useState("");

  const fetchSeqRef = useRef(0);
  const inFlightVersionRef = useRef<number | null>(null);
  const prevProjectRef = useRef(projectId);
  const prevViewerRef = useRef(viewer);
  const latestGraphRef = useRef(graph);
  const latestSelectedRoundRef = useRef(selectedRoundId);
  const latestProjectRef = useRef(projectId);
  const latestViewerRef = useRef(viewer);
  latestGraphRef.current = graph;
  latestSelectedRoundRef.current = selectedRoundId;
  latestProjectRef.current = projectId;
  latestViewerRef.current = viewer;

  const tasks = useMemo(
    () => (graph?.nodes ?? []).filter((n) => n.kind === "task"),
    [graph?.nodes],
  );
  const rounds = useMemo(
    () => (graph?.nodes ?? []).filter((n) => n.kind === "round"),
    [graph?.nodes],
  );
  const depEdges = useMemo(
    () => (graph?.edges ?? []).filter((e) => e.kind === "depends_on"),
    [graph?.edges],
  );
  const containsEdges = useMemo(
    () => (graph?.edges ?? []).filter((e) => !e.kind || e.kind === "contains"),
    [graph?.edges],
  );

  // Clear selection and private summary when workspace changes
  useEffect(() => {
    if (prevProjectRef.current !== projectId) {
      prevProjectRef.current = projectId;
      fetchSeqRef.current += 1;
      setSummaryOpenRoundId("");
      setSummaryState({ loading: false, data: null, error: "", viewer, projectId });
      setNotice("");
      onSelectTask("");
      onSelectRound("");
    }
  }, [projectId, viewer, onSelectTask, onSelectRound]);

  // Clear private summary immediately when viewer switches
  useEffect(() => {
    if (prevViewerRef.current !== viewer) {
      prevViewerRef.current = viewer;
      fetchSeqRef.current += 1;
      setSummaryOpenRoundId("");
      setSummaryState({ loading: false, data: null, error: "", viewer, projectId });
    }
  }, [viewer, projectId]);

  // Validate current selection after refresh/reconnect
  useEffect(() => {
    if (!graph) return;
    if (selectedRoundId) {
      const roundExists = rounds.some((r) => r.id === selectedRoundId);
      if (!roundExists) {
        const parentTaskExists = selectedTaskId && tasks.some((t) => t.id === selectedTaskId);
        onSelectRound("");
        setSummaryOpenRoundId("");
        setSummaryState({ loading: false, data: null, error: "", viewer, projectId });
        if (parentTaskExists) {
          setNotice("原选中的轮次已不可用，已回退到所属任务。");
        } else {
          onSelectTask("");
          setNotice("原选中的任务与轮次已不存在，已回到任务列表。");
        }
        return;
      }
    }
    if (selectedTaskId && !tasks.some((t) => t.id === selectedTaskId)) {
      onSelectTask("");
      onSelectRound("");
      setSummaryOpenRoundId("");
      setSummaryState({ loading: false, data: null, error: "", viewer, projectId });
      setNotice("原选中的任务已不存在，已回到任务列表。");
    }
  }, [graph, tasks, rounds, selectedTaskId, selectedRoundId, viewer, projectId, onSelectTask, onSelectRound]);

  const effectiveTaskId = selectedTaskId || (tasks.length > 0 ? tasks[0]!.id : "");
  const effectiveTask = tasks.find((t) => t.id === effectiveTaskId) ?? null;

  const taskRounds = useMemo(() => {
    if (!effectiveTaskId) return [];
    const childIds = new Set(
      containsEdges.filter((e) => e.from === effectiveTaskId).map((e) => e.to),
    );
    return rounds.filter((r) => r.taskId === effectiveTaskId || childIds.has(r.id));
  }, [effectiveTaskId, containsEdges, rounds]);

  const prereqs = useMemo(
    () =>
      depEdges
        .filter((e) => e.to === effectiveTaskId)
        .map((e) => tasks.find((t) => t.id === e.from))
        .filter((t): t is TaskFlowNode => Boolean(t)),
    [depEdges, effectiveTaskId, tasks],
  );
  const dependents = useMemo(
    () =>
      depEdges
        .filter((e) => e.from === effectiveTaskId)
        .map((e) => tasks.find((t) => t.id === e.to))
        .filter((t): t is TaskFlowNode => Boolean(t)),
    [depEdges, effectiveTaskId, tasks],
  );

  const loadSummary = async (roundId: string) => {
    const seq = ++fetchSeqRef.current;
    const expectedProject = projectId;
    const expectedViewer = viewer;
    const requestedDetail = latestGraphRef.current?.roundDetails?.[roundId];
    inFlightVersionRef.current =
      requestedDetail?.summaryRef.status === "available" ? requestedDetail.summaryRef.version : null;
    setSummaryOpenRoundId(roundId);
    setSummaryState({ loading: true, data: null, error: "", viewer: expectedViewer, projectId: expectedProject });
    try {
      const data = await onFetchRoundSummary(roundId);
      if (
        fetchSeqRef.current !== seq ||
        latestProjectRef.current !== expectedProject ||
        latestViewerRef.current !== expectedViewer ||
        latestSelectedRoundRef.current !== roundId
      ) {
        return;
      }
      const currentDetail = latestGraphRef.current?.roundDetails?.[roundId];
      if (
        !currentDetail ||
        currentDetail.summaryRef.status !== "available" ||
        data.roundId !== roundId ||
        data.version !== currentDetail.summaryRef.version
      ) {
        inFlightVersionRef.current = null;
        setSummaryState({
          loading: false,
          data: null,
          error: "",
          viewer: expectedViewer,
          projectId: expectedProject,
        });
        return;
      }
      inFlightVersionRef.current = null;
      setSummaryState({ loading: false, data, error: "", viewer: expectedViewer, projectId: expectedProject });
    } catch (err) {
      if (
        fetchSeqRef.current !== seq ||
        latestProjectRef.current !== expectedProject ||
        latestViewerRef.current !== expectedViewer ||
        latestSelectedRoundRef.current !== roundId
      ) {
        return;
      }
      inFlightVersionRef.current = null;
      setSummaryState({
        loading: false,
        data: null,
        error: err instanceof Error ? err.message : "读取摘要失败",
        viewer: expectedViewer,
        projectId: expectedProject,
      });
    }
  };

  // Invalidate or refresh open summary when graph revision updates (e.g. summary version bumped)
  useEffect(() => {
    if (!summaryOpenRoundId) return;
    if (summaryOpenRoundId !== selectedRoundId) {
      fetchSeqRef.current += 1;
      inFlightVersionRef.current = null;
      setSummaryOpenRoundId("");
      setSummaryState({ loading: false, data: null, error: "", viewer, projectId });
      return;
    }
    const detail = graph?.roundDetails?.[summaryOpenRoundId];
    if (detail?.summaryRef.status === "available") {
      if (
        summaryState.loading &&
        inFlightVersionRef.current !== null &&
        inFlightVersionRef.current !== detail.summaryRef.version
      ) {
        fetchSeqRef.current += 1;
        inFlightVersionRef.current = null;
        setSummaryState({ loading: false, data: null, error: "", viewer, projectId });
      } else if (
        summaryState.viewer === viewer &&
        summaryState.projectId === projectId &&
        summaryState.data &&
        summaryState.data.version !== detail.summaryRef.version
      ) {
        void loadSummary(summaryOpenRoundId);
      }
    } else if (detail) {
      fetchSeqRef.current += 1;
      inFlightVersionRef.current = null;
      setSummaryState({
        loading: false,
        data: null,
        error: detail.summaryRef.reason ?? "摘要不可用或已阻断",
        viewer,
        projectId,
      });
    }
  }, [graph?.revision, summaryOpenRoundId, selectedRoundId, viewer, projectId]);

  const svgHeight = Math.max(96, 36 + Math.max(tasks.length, rounds.length) * 34);

  return (
    <section className="task-flow" aria-label="任务流程">
      <div className="task-flow-header">
        <h3>任务流程</h3>
        {graph?.revision && (
          <details className="inline-tech-fold">
            <summary>技术详情</summary>
            <span className="meta mono">图修订 {graph.revision}</span>
          </details>
        )}
      </div>

      {notice && (
        <p className="status-box" role="status">
          {notice}
        </p>
      )}

      <div className="task-spine" role="group" aria-label="任务主干">
        {tasks.length === 0 ? (
          <p className="meta">暂无任务。在对话中讨论方案后，点击消息下方的「整理为方案」即可生成任务。</p>
        ) : (
          tasks.map((task) => {
            const isSelected = task.id === effectiveTaskId;
            const taskPrereqs = depEdges.filter((e) => e.to === task.id).length;
            return (
              <button
                key={task.id}
                type="button"
                className={`task-node-btn ${isSelected ? "selected" : ""}`}
                aria-pressed={isSelected}
                data-task-id={task.id}
                onClick={() => {
                  setNotice("");
                  onSelectTask(task.id);
                  if (selectedRoundId) {
                    const detail = graph?.roundDetails?.[selectedRoundId];
                    if (detail && detail.taskId !== task.id) {
                      onSelectRound("");
                      setSummaryOpenRoundId("");
                      setSummaryState({ loading: false, data: null, error: "", viewer, projectId });
                    }
                  }
                }}
              >
                <span>{task.label}</span>
                {taskPrereqs > 0 && <small className="dep-tag">前置 {taskPrereqs}</small>}
              </button>
            );
          })
        )}
      </div>

      <svg
        data-testid="relationship-graph"
        viewBox={`0 0 360 ${svgHeight}`}
        width="100%"
        role="img"
        aria-label="任务主干与 round 分支关系图"
      >
        <defs>
          <marker id="dep-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
            <path d="M0,0 L8,4 L0,8 Z" fill="#6156c4" />
          </marker>
        </defs>
        {depEdges.map((edge) => {
          const fromIdx = tasks.findIndex((t) => t.id === edge.from);
          const toIdx = tasks.findIndex((t) => t.id === edge.to);
          if (fromIdx < 0 || toIdx < 0) return null;
          const y1 = 24 + fromIdx * 34;
          const y2 = 24 + toIdx * 34;
          const midX = 16 + ((fromIdx + toIdx) % 3) * 8;
          return (
            <path
              key={`dep-${edge.from}-${edge.to}`}
              d={`M 40 ${y1} Q ${midX} ${(y1 + y2) / 2} 40 ${y2}`}
              fill="none"
              stroke="#6156c4"
              strokeWidth="2"
              markerEnd="url(#dep-arrow)"
            />
          );
        })}
        {containsEdges.map((edge) => {
          const fromIdx = tasks.findIndex((t) => t.id === edge.from);
          const toIdx = rounds.findIndex((r) => r.id === edge.to);
          return fromIdx >= 0 && toIdx >= 0 ? (
            <line
              key={`cnt-${edge.from}-${edge.to}`}
              x1="52"
              y1={24 + fromIdx * 34}
              x2="268"
              y2={24 + toIdx * 34}
              stroke="#5b7896"
              strokeWidth="1.5"
            />
          ) : null;
        })}
        {tasks.map((task, index) => (
          <g key={task.id}>
            <circle
              cx="40"
              cy={24 + index * 34}
              r="11"
              fill={task.id === effectiveTaskId ? "#6156c4" : "#244a72"}
            />
            <text x="58" y={28 + index * 34} fontSize="11" fill="#1d2733">
              {task.label.slice(0, 18)}
            </text>
          </g>
        ))}
        {rounds.map((round, index) => (
          <g key={round.id}>
            <circle
              cx="280"
              cy={24 + index * 34}
              r="10"
              fill={round.id === selectedRoundId ? "#6156c4" : "#7a9ab5"}
            />
            <text x="296" y={28 + index * 34} fontSize="10" fill="#51657c">
              {round.label.slice(0, 12)}
            </text>
          </g>
        ))}
      </svg>

      {effectiveTask && (
        <div className="task-flow-selected">
          <div className="task-flow-title">
            <strong>{effectiveTask.label}</strong>
            <span className="meta">
              {taskStateLabel(effectiveTask.state)}
              {effectiveTask.synthetic ? " · 系统内置作用域" : ""} · {taskRounds.length} 个轮次
            </span>
          </div>
          {(prereqs.length > 0 || dependents.length > 0) && (
            <div className="task-flow-deps">
              {prereqs.length > 0 && (
                <div>
                  前置：{prereqs.map((p) => p.label).join("、")}
                </div>
              )}
              {dependents.length > 0 && (
                <div>
                  后续：{dependents.map((d) => d.label).join("、")}
                </div>
              )}
            </div>
          )}

          <div className="round-branch">
            <h4>轮次记录</h4>
            {taskRounds.length === 0 ? (
              <p className="meta">暂无轮次</p>
            ) : (
              <div className="round-list">
                {taskRounds.map((round) => {
                  const detail = graph?.roundDetails?.[round.id];
                  const isOpen = selectedRoundId === round.id;
                  const verdict = detail?.verdict ?? round.state ?? "draft";
                  return (
                    <div key={round.id} className={`round-item ${isOpen ? "open" : ""}`}>
                      <button
                        type="button"
                        className="round-pick"
                        aria-expanded={isOpen}
                        data-round-id={round.id}
                        onClick={() => {
                          setNotice("");
                          if (isOpen) {
                            onSelectRound("");
                            setSummaryOpenRoundId("");
                            setSummaryState({ loading: false, data: null, error: "", viewer, projectId });
                          } else {
                            onSelectTask(effectiveTask.id);
                            onSelectRound(round.id);
                            setSummaryOpenRoundId("");
                            setSummaryState({ loading: false, data: null, error: "", viewer, projectId });
                          }
                        }}
                      >
                        <span className="round-label">{round.label}</span>
                        <span className={`verdict-badge verdict-${verdict}`}>
                          {verdictLabel(verdict)}
                        </span>
                      </button>

                      {isOpen && detail && (
                        <article className="round-detail" aria-label={`轮次详情 ${round.label}`}>
                          <div className="round-meta-row">
                            <span>正式裁决：{verdictLabel(detail.verdict)}</span>
                            <span>轮次状态：{taskStateLabel(detail.state)}</span>
                          </div>

                          <div className="round-summary-actions">
                            {detail.summaryRef.status === "available" ? (
                              <>
                                <p
                                  className="meta"
                                  data-summary-verified={
                                    summaryState.viewer === viewer &&
                                    summaryState.projectId === projectId &&
                                    summaryState.data?.roundId === round.id &&
                                    summaryState.data.version === detail.summaryRef.version &&
                                    summaryState.data.verifiedBody
                                      ? "verified"
                                      : detail.summaryRef.verifiedBody
                                        ? "verified"
                                        : "unverified"
                                  }
                                >
                                  {summaryState.viewer === viewer &&
                                  summaryState.projectId === projectId &&
                                  summaryState.data?.roundId === round.id &&
                                  summaryState.data.version === detail.summaryRef.version &&
                                  summaryState.data.verifiedBody
                                    ? `唯一摘要 v${detail.summaryRef.version}（正文已校验）`
                                    : `已定位摘要 v${detail.summaryRef.version}（正文未校验，点击按需读取）`}
                                </p>
                                <button
                                  type="button"
                                  className="secondary-btn"
                                  onClick={() => void loadSummary(round.id)}
                                >
                                  查看原始摘要（v{detail.summaryRef.version}）
                                </button>
                              </>
                            ) : detail.summaryRef.status === "unauthorized" ? (
                              <p className="meta" role="status" data-summary-status="unauthorized">
                                当前角色无权查看该轮次摘要
                              </p>
                            ) : detail.summaryRef.status === "tampered" ||
                              detail.summaryRef.status === "identity_mismatch" ? (
                              <p className="error" role="alert" data-summary-status={detail.summaryRef.status}>
                                摘要校验失败（{detail.summaryRef.status}）：{detail.summaryRef.reason ?? "已阻断正文"}
                              </p>
                            ) : detail.summaryRef.status === "missing" && detail.summaryRef.reason ? (
                              <p className="error" role="alert" data-summary-status="missing">
                                摘要文件缺失：{detail.summaryRef.reason}
                              </p>
                            ) : (
                              <p className="meta">暂无已关闭唯一摘要（未证实）</p>
                            )}
                          </div>

                          <details className="sub-fold">
                            <summary>技术详情（来源、Run 与证据）</summary>
                            <div className="meta" style={{ marginTop: "6px" }}>
                              裁决来源：{detail.verdictSource} · 轮次 ID：{detail.roundId}
                            </div>
                            {detail.modelApiUsage && (
                              <p className="meta">
                                真实调用记录：DeepSeek {detail.modelApiUsage.deepseek} 次 · OpenAI{" "}
                                {detail.modelApiUsage.openai} 次（来源：{detail.modelApiUsage.source}）
                              </p>
                            )}
                            {detail.runs.length > 0 && (
                              <div className="round-runs">
                                <strong>Run 终态（独立于正式裁决）</strong>
                                <ul>
                                  {detail.runs.map((r) => (
                                    <li key={r.id}>
                                      Run {r.id.slice(0, 8)} · {r.state} · exit {r.exitCode ?? "null"}
                                      {r.endReason ? ` · ${r.endReason}` : ""}
                                    </li>
                                  ))}
                                </ul>
                              </div>
                            )}
                            <div className="round-evidence">
                              <strong>可用证据</strong>
                              {detail.evidenceRefs.length === 0 ? (
                                <p className="meta">未证实（暂无已登记证据）</p>
                              ) : (
                                <ul>
                                  {detail.evidenceRefs.map((ev) => (
                                    <li key={ev.id}>
                                      <span>{ev.label}</span> · <span>{ev.status}</span> · <span>{ev.note}</span>
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </div>
                          </details>

                          {summaryOpenRoundId === round.id &&
                            summaryState.viewer === viewer &&
                            summaryState.projectId === projectId && (
                              <div className="round-summary-viewer" aria-label="原始验收摘要">
                                {summaryState.loading && <p className="meta">正在按需读取摘要…</p>}
                                {summaryState.error && (
                                  <p className="error" role="alert">
                                    {summaryState.error}
                                  </p>
                                )}
                                {detail.summaryRef.status === "available" &&
                                  summaryState.data &&
                                  summaryState.data.roundId === round.id &&
                                  summaryState.data.version === detail.summaryRef.version && (
                                    <>
                                      <div className="meta">
                                        唯一摘要 v{summaryState.data.version} · 裁决 {summaryState.data.result} · 正文已校验
                                      </div>
                                      <pre>{summaryState.data.markdown}</pre>
                                    </>
                                  )}
                              </div>
                            )}
                        </article>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
