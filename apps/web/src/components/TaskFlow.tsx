import type { PlanSummary } from "./PlanCard.tsx";
import type { DevelopmentRoundSummary } from "./DevelopmentRound.tsx";
import { useEffect, useMemo, useRef, useState } from "react";

export interface TaskFlowNode {
  id: string;
  label: string;
  kind: "task" | "round" | string;
  state?: string;
  synthetic?: boolean;
  progress?: string;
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
  taskConversations?: Record<string, string[]>;
  messageBindings?: Record<string, { taskId: string; roundId: string; source: string }>;
  ambiguousReplyIds?: string[];
}

// Display labels never overwrite persisted task state or formal verdicts.
export function taskProgressGraph(graph: TaskFlowGraph | undefined, plans: PlanSummary[], rounds: DevelopmentRoundSummary[]) {
  if (!graph) return undefined;
  const progress = new Map<string, string>();
  const lastByPlan = new Map(rounds.map(r => [r.planId, r]));
  for (const plan of plans) {
    const round = lastByPlan.get(plan.planId);
    let label = { draft: "草稿", review_pending: "审核中", awaiting_user: "待批准", approved: "待实施",
      rejected: plan.reviewResultMessageId ? "已驳回" : "已放弃" }[plan.state];
    if (round && round.planVersion === plan.version) {
      label = round.applyHistory?.status === "reverted" ? "已回退"
        : round.closure?.status === "blocked" ? "待收尾"
        : round.closure?.status === "complete" ? "已收尾" : ({
        frozen: "待实施", dispatched: round.jobState === "succeeded" ? "待验收" : "实施中",
        running: "实施中", submitted: "待验收", verifying: "验收中", verified: "待采纳",
        failed: round.jobState === "cancelled" ? "已取消" : "未通过", unknown: "待核实",
        applying: "采纳中", apply_conflict: "有冲突", applied: "已采纳",
      })[round.state];
    }
    progress.set(plan.roundId, label);
  }
  // A newer draft or completed round cannot clear another round's unresolved outcome.
  const attention = ["待核实", "有冲突", "未通过", "待收尾", "待采纳", "待批准", "待验收", "验收中", "实施中", "待实施", "审核中", "草稿"];
  const rank = (label: string) => {
    const index = attention.indexOf(label);
    return index < 0 ? attention.length : index;
  };
  const counts = new Map<string, number>();
  for (const n of graph.nodes) {
    if (n.kind === "task") counts.set(n.label, (counts.get(n.label) ?? 0) + 1);
    if (n.kind === "round" && n.taskId && progress.has(n.id)) {
      const next = progress.get(n.id)!;
      if (rank(next) <= rank(progress.get(n.taskId) ?? "")) progress.set(n.taskId, next);
    }
  }
  const nodes = graph.nodes.map(n => ({
    ...n, progress: progress.get(n.id),
    label: n.kind === "task" && (counts.get(n.label) ?? 0) > 1 ? n.label + " · " + n.id.slice(0, 6) : n.label,
  }));
  return { ...graph, nodes };
}

export interface LoadedRoundSummary {
  roundId: string;
  version: number;
  result: string;
  markdown: string;
  verifiedBody?: boolean;
}

interface TaskFlowProps {
  conversations?: {id: string; title: string}[];
  conversationId?: string | null;
  currentTaskIds?: string[];
  onJumpConversation?: (id: string) => void;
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

function verdictStampClass(verdict: string): string {
  switch (verdict) {
    case "verified":
    case "completed":
    case "done":
      return "stamp stamp-adopted";
    case "active":
    case "running":
      return "stamp stamp-build";
    case "deferred":
      return "stamp stamp-review";
    case "failed":
    case "blocked":
      return "stamp stamp-rejected";
    default:
      return "stamp stamp-plan";
  }
}

function svgStampKind(stateOrVerdict?: string): "plan" | "build" | "review" | "adopted" | "rejected" {
  switch (stateOrVerdict) {
    case "verified":
    case "completed":
    case "done":
      return "adopted";
    case "active":
    case "running":
      return "build";
    case "deferred":
      return "review";
    case "failed":
    case "blocked":
      return "rejected";
    default:
      return "plan";
  }
}

function nodeStatusColor(kind: "task" | "round", stateOrVerdict?: string): string {
  switch (stateOrVerdict) {
    case "verified":
    case "completed":
    case "done":
      return "var(--ok)";
    case "active":
    case "running":
      return "var(--ink-primary)";
    case "failed":
    case "blocked":
      return "var(--danger)";
    case "deferred":
      return "var(--warn)";
    case "draft":
    case "unknown":
      return "var(--ink-muted)";
    default:
      return kind === "task" ? "var(--ink-primary)" : "var(--ink-muted)";
  }
}

function formatTaskDisplayLabel(label: string): string {
  const stripped = label.replace(/^Direct Build:\s*/i, "").trim();
  return stripped || label;
}

function truncateGraphLabel(text: string, maxUnits: number): string {
  let units = 0;
  let out = "";
  for (const ch of text) {
    const step = ch.charCodeAt(0) > 127 ? 2 : 1;
    if (units + step > maxUnits) {
      return `${out.trimEnd()}…`;
    }
    units += step;
    out += ch;
  }
  return out;
}

export function TaskFlow({
  projectId,
  viewer,
  graph: projectGraph,
  currentTaskIds, conversations, conversationId, onJumpConversation,
  selectedTaskId,
  selectedRoundId,
  onSelectTask,
  onSelectRound,
  onFetchRoundSummary,
}: TaskFlowProps) {
  const [showDiagram, setShowDiagram] = useState(false);
  // A direct task link can come from another conversation or an unlinked task.
  // Show the actual selection before validating it against the filtered graph.
  const [wholeProject, setWholeProject] = useState(() =>
    !!selectedTaskId && !!currentTaskIds && !currentTaskIds.includes(selectedTaskId) &&
    !!projectGraph?.nodes.some(node => node.kind === "task" && node.id === selectedTaskId));
  const graph = useMemo(() => {
    if (!projectGraph || wholeProject || !currentTaskIds) return projectGraph;
    const ids = new Set(currentTaskIds);
    const nodes = projectGraph.nodes.filter(node => ids.has(node.taskId ?? node.id));
    const included = new Set(nodes.map(node => node.id));
    const edges = projectGraph.edges.filter(e => included.has(e.from) && included.has(e.to));
    return { ...projectGraph, nodes, edges };
  }, [projectGraph, currentTaskIds, wholeProject]);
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
  const roundLabels = useMemo(() => {
    const labels = new Map<string, string>();
    const positions = new Map<string, number>();
    const titles = new Map(tasks.map(t => [t.id, t.label]));
    for (const r of rounds) {
      const task = r.taskId ?? "";
      const index = (positions.get(task) ?? 0) + 1;
      positions.set(task, index);
      labels.set(r.id, r.label === titles.get(task) ? "第 " + index + " 轮" : r.label);
    }
    return labels;
  }, [tasks, rounds]);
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

  const handleSelectTaskNode = (taskId: string) => {
    setNotice("");
    onSelectTask(taskId);
    if (selectedRoundId) {
      const detail = graph?.roundDetails?.[selectedRoundId];
      if (detail && detail.taskId !== taskId) {
        onSelectRound("");
        setSummaryOpenRoundId("");
        setSummaryState({ loading: false, data: null, error: "", viewer, projectId });
      }
    }
  };

  const handleSelectRoundNode = (round: TaskFlowNode) => {
    setNotice("");
    const parentTaskId =
      round.taskId ||
      containsEdges.find((e) => e.to === round.id)?.from ||
      graph?.roundDetails?.[round.id]?.taskId ||
      effectiveTaskId;
    if (parentTaskId) {
      onSelectTask(parentTaskId);
    }
    onSelectRound(round.id);
    setSummaryOpenRoundId("");
    setSummaryState({ loading: false, data: null, error: "", viewer, projectId });
  };

  const PAD_X = 24;
  const PAD_TOP = 24;
  const PAD_BOTTOM = 28;
  const NODE_H = 44;
  const ROW_GAP = 14;
  const ROW_STEP = NODE_H + ROW_GAP;
  const TASK_W = 220;
  const ROUND_W = 244;
  const COL_GAP = 72;
  const DEP_GUTTER = depEdges.length > 0 ? 32 : 0;
  const taskX = PAD_X + DEP_GUTTER;
  const roundX = taskX + TASK_W + COL_GAP;
  const tasksHeight = tasks.length > 0 ? tasks.length * NODE_H + (tasks.length - 1) * ROW_GAP : NODE_H;
  const roundsHeight = rounds.length > 0 ? rounds.length * NODE_H + (rounds.length - 1) * ROW_GAP : NODE_H;
  const svgHeight = Math.max(
    96,
    Math.max(tasksHeight, roundsHeight) + PAD_TOP + PAD_BOTTOM,
  );
  const svgWidth = Math.max(
    320,
    rounds.length > 0 ? roundX + ROUND_W + PAD_X : taskX + TASK_W + PAD_X,
  );

  return (
    <section className="task-flow" aria-label="任务流程">
      <div className="task-flow-header">
        {currentTaskIds ? (
          <div className="button-row" role="group" aria-label="任务图范围">
            {[false, true].map(all => <button type="button" key={String(all)}
              className={all === wholeProject ? "btn btn-primary" : "btn btn-ghost"}
              aria-pressed={wholeProject === all} onClick={() => {
                if (all === wholeProject) return;
                setWholeProject(all);
                setNotice("");
                if (!all && !currentTaskIds.includes(selectedTaskId)) {
                  onSelectTask("");
                  onSelectRound("");
                  setSummaryOpenRoundId("");
                }
              }}>{all ? "整个项目" : "当前对话"}</button>)}
          </div>
        ) : <h3>任务流程</h3>}
        {graph?.revision && (
          <details className="inline-tech-fold">
            <summary>技术详情</summary>
            <span className="meta mono">图修订 {graph.revision}</span>
          </details>
        )}
      </div>

      {effectiveTask && onJumpConversation && (graph?.taskConversations?.[effectiveTaskId] ?? []).length > 0 && (
        <div className="button-row" aria-label="关联对话">
          <span className="meta">关联对话</span>
          {graph?.taskConversations?.[effectiveTaskId]?.map(id => {
            const conversation = conversations?.find(c => c.id === id);
            return conversation && <button key={id} type="button" className="btn btn-soft"
              disabled={id === conversationId} onClick={() => onJumpConversation(id)}>
              {conversation.title}{id === conversationId ? " · 当前" : ""}
            </button>;
          })}
        </div>
      )}
      {notice && (
        <p className="status-box" role="status">
          {notice}
        </p>
      )}

      <div className="task-spine" role="group" aria-label="任务主干">
        {tasks.length === 0 ? (
          <div className="task-flow-empty" role="status">
            <p className="task-flow-empty-title">暂无任务流程</p>
            <p className="task-flow-empty-desc">
              {currentTaskIds && !wholeProject ? "当前对话还没有关联任务。可切换到整个项目查看其他任务。" : "在对话中点击「整理为方案」创建任务。"}
            </p>
          </div>
        ) : (
          tasks.map((task) => {
            const isSelected = task.id === effectiveTaskId;
            const taskPrereqs = depEdges.filter((e) => e.to === task.id).length;
            const displayLabel = formatTaskDisplayLabel(task.label);
            return (
              <button
                key={task.id}
                type="button"
                className={`task-node-btn ${isSelected ? "selected" : ""}`}
                aria-pressed={isSelected}
                data-task-id={task.id}
                title={task.label}
                onClick={() => handleSelectTaskNode(task.id)}
              >
                <span className="task-node-label">{displayLabel}</span>
                {taskPrereqs > 0 && <small className="dep-tag">前置 {taskPrereqs}</small>}
              </button>
            );
          })
        )}
      </div>

      {tasks.length > 0 && <button type="button" className="btn btn-ghost task-diagram-switch"
        aria-expanded={showDiagram} onClick={() => setShowDiagram(!showDiagram)}>
        {showDiagram ? "收起关系图" : "展开关系图"}
      </button>}
      <div className={`task-graph-canvas${showDiagram ? " expanded" : ""}`} hidden={!tasks.length}>
        <svg
          data-testid="relationship-graph"
          viewBox={`0 0 ${svgWidth} ${svgHeight}`}
          width={svgWidth}
          height={svgHeight}
          role="img"
          aria-label="任务与轮次关系图"
        >
          <defs>
            <marker
              id="dep-arrow"
              markerWidth="7"
              markerHeight="7"
              refX="6"
              refY="3.5"
              orient="auto"
            >
              <path d="M0,0.5 L6.5,3.5 L0,6.5 Z" fill="var(--rule-strong)" />
            </marker>
          </defs>

          {depEdges.map((edge) => {
            const fromIdx = tasks.findIndex((t) => t.id === edge.from);
            const toIdx = tasks.findIndex((t) => t.id === edge.to);
            if (fromIdx < 0 || toIdx < 0) return null;
            const y1 = PAD_TOP + fromIdx * ROW_STEP + NODE_H / 2;
            const y2 = PAD_TOP + toIdx * ROW_STEP + NODE_H / 2;
            const curveX = Math.max(10, taskX - 20 - ((fromIdx + toIdx) % 3) * 6);
            return (
              <path
                key={`dep-${edge.from}-${edge.to}`}
                className="task-graph-edge task-graph-edge-dep"
                d={`M ${taskX} ${y1} C ${curveX} ${y1}, ${curveX} ${y2}, ${taskX - 3} ${y2}`}
                fill="none"
                stroke="var(--rule-strong)"
                strokeWidth="1.5"
                strokeDasharray="4 3"
                markerEnd="url(#dep-arrow)"
              />
            );
          })}

          {containsEdges.map((edge) => {
            const fromIdx = tasks.findIndex((t) => t.id === edge.from);
            const toIdx = rounds.findIndex((r) => r.id === edge.to);
            if (fromIdx < 0 || toIdx < 0) return null;
            const x1 = taskX + TASK_W;
            const y1 = PAD_TOP + fromIdx * ROW_STEP + NODE_H / 2;
            const x2 = roundX;
            const y2 = PAD_TOP + toIdx * ROW_STEP + NODE_H / 2;
            const cx1 = x1 + COL_GAP * 0.5;
            const cx2 = x2 - COL_GAP * 0.5;
            const isHighlighted = edge.from === effectiveTaskId || edge.to === selectedRoundId;
            return (
              <path
                key={`cnt-${edge.from}-${edge.to}`}
                className={`task-graph-edge ${isHighlighted ? "highlighted" : ""}`}
                d={`M ${x1} ${y1} C ${cx1} ${y1}, ${cx2} ${y2}, ${x2} ${y2}`}
                fill="none"
                stroke={isHighlighted ? "var(--ink-primary)" : "var(--rule-hair)"}
                strokeWidth={isHighlighted ? 1.5 : 1}
                strokeLinecap="square"
              />
            );
          })}

          {tasks.map((task, index) => {
            const y = PAD_TOP + index * ROW_STEP;
            const isSelected = task.id === effectiveTaskId;
            const stateText = task.progress ?? taskStateLabel(task.state);
            const stampKind = svgStampKind(task.state);
            const displayLabel = formatTaskDisplayLabel(task.label);
            const dotColor = nodeStatusColor("task", task.state);
            const badgeW = 48;
            const badgeH = 20;
            const badgeX = taskX + TASK_W - badgeW - 10;
            const badgeY = y + (NODE_H - badgeH) / 2;
            return (
              <g
                key={task.id}
                className={`task-graph-node ${isSelected ? "selected" : ""}`}
                role="button"
                tabIndex={0}
                aria-label={`任务：${task.label}（${stateText}）`}
                aria-pressed={isSelected}
                onClick={() => handleSelectTaskNode(task.id)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleSelectTaskNode(task.id);
                  }
                }}
              >
                <title>{`${task.label} · ${stateText}`}</title>
                <rect
                  x={taskX}
                  y={y}
                  width={TASK_W}
                  height={NODE_H}
                  rx={4}
                  ry={4}
                  className="task-graph-card"
                />
                <circle
                  cx={taskX + 16}
                  cy={y + NODE_H / 2}
                  r={4}
                  fill={isSelected ? "var(--seal-fill)" : "var(--paper-surface)"}
                  stroke={isSelected ? "var(--seal-line)" : dotColor}
                  strokeWidth={1.5}
                />
                <text
                  x={taskX + 28}
                  y={y + NODE_H / 2}
                  dominantBaseline="central"
                  className="task-graph-label"
                >
                  {truncateGraphLabel(displayLabel, 18)}
                </text>
                <rect
                  x={badgeX}
                  y={badgeY}
                  width={badgeW}
                  height={badgeH}
                  rx={2}
                  ry={2}
                  className={`task-graph-badge-bg stamp-svg-${stampKind}`}
                />
                <text
                  x={badgeX + badgeW / 2}
                  y={y + NODE_H / 2}
                  textAnchor="middle"
                  dominantBaseline="central"
                  className={`task-graph-badge-text stamp-svg-text-${stampKind}`}
                >
                  {truncateGraphLabel(stateText, 6)}
                </text>
              </g>
            );
          })}

          {rounds.map((round, index) => {
            const y = PAD_TOP + index * ROW_STEP;
            const isSelected = round.id === selectedRoundId;
            const detail = graph?.roundDetails?.[round.id];
            const verdict = detail?.verdict ?? round.state ?? "draft";
            const stampKind = svgStampKind(verdict);
            const badgeText = round.progress ?? verdictLabel(verdict);
            const dotColor = nodeStatusColor("round", verdict);
            const badgeW = 50;
            const badgeH = 20;
            const badgeX = roundX + ROUND_W - badgeW - 10;
            const badgeY = y + (NODE_H - badgeH) / 2;
            return (
              <g
                key={round.id}
                className={`task-graph-node ${isSelected ? "selected" : ""}`}
                role="button"
                tabIndex={0}
                aria-label={`轮次：${round.label}（${badgeText}）`}
                aria-pressed={isSelected}
                onClick={() => handleSelectRoundNode(round)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    handleSelectRoundNode(round);
                  }
                }}
              >
                <title>{`${round.label} · ${badgeText}`}</title>
                <rect
                  x={roundX}
                  y={y}
                  width={ROUND_W}
                  height={NODE_H}
                  rx={4}
                  ry={4}
                  className="task-graph-card"
                />
                <circle
                  cx={roundX + 16}
                  cy={y + NODE_H / 2}
                  r={4}
                  fill={isSelected ? "var(--seal-fill)" : "var(--paper-surface)"}
                  stroke={isSelected ? "var(--seal-line)" : dotColor}
                  strokeWidth={1.5}
                />
                <text
                  x={roundX + 28}
                  y={y + NODE_H / 2}
                  dominantBaseline="central"
                  className="task-graph-label"
                >
                  {truncateGraphLabel(roundLabels.get(round.id) ?? round.label, 21)}
                </text>
                <rect
                  x={badgeX}
                  y={badgeY}
                  width={badgeW}
                  height={badgeH}
                  rx={2}
                  ry={2}
                  className={`task-graph-badge-bg stamp-svg-${stampKind}`}
                />
                <text
                  x={badgeX + badgeW / 2}
                  y={y + NODE_H / 2}
                  textAnchor="middle"
                  dominantBaseline="central"
                  className={`task-graph-badge-text stamp-svg-text-${stampKind}`}
                >
                  {truncateGraphLabel(badgeText, 6)}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {effectiveTask && (
        <div className="task-flow-selected">
          <div className="task-flow-title">
            <strong>{effectiveTask.label}</strong>
            <span className="meta">
              {effectiveTask.progress ?? taskStateLabel(effectiveTask.state)} · {taskRounds.length} 个轮次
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
                {taskRounds.map((round, index) => {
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
                        <span className="round-label">第 {index + 1} 轮 · {round.label}</span>
                        <span className={`verdict-badge verdict-${verdict} ${verdictStampClass(verdict)}`}>
                          {round.progress ?? verdictLabel(verdict)}
                        </span>
                      </button>

                      {isOpen && detail && (
                        <article className="round-detail" aria-label={`轮次详情 ${round.label}`}>
                          {detail.verdict !== "draft" && <div className="round-meta-row">
                            <span>正式裁决 · {verdictLabel(detail.verdict)}</span>
                          </div>}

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
                                  className="btn btn-soft btn-xs secondary-btn"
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
                            ) : null}
                          </div>

                          <details className="sub-fold">
                            <summary>技术详情</summary>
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
