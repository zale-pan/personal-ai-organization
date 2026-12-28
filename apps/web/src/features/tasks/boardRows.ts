import type { WorkGroup, WorkSummary } from "../../../../../packages/graph/work-summary.ts";
import type { State } from "../../types.ts";
import type { DirectBuildFileStat } from "../../components/DirectBuildCard.tsx";
import { workProgressText } from "../../components/reviewMessage.ts";
import { matchesOutcome } from "../review/outcomeIndex.ts";

export const groupLabels: Record<WorkGroup, string> = {
  attention: "待我处理", running: "进行中", queued: "排队中", planned: "已规划", done: "历史记录",
};
export const filterLabels: Record<WorkGroup, string> = {
  attention: "待处理", running: "进行中", queued: "排队", planned: "已规划", done: "历史",
};
export const groups = Object.keys(groupLabels) as WorkGroup[];

export function fileChangeText(file: DirectBuildFileStat) {
  if (file.unavailableReason) return "差异不可用";
  if (file.binary) return "二进制";
  if (file.truncated) return "预览不全";
  if (file.additions == null || file.deletions == null) return "差异不可用";
  return `+${file.additions} −${file.deletions}`;
}

export type BoardTitleData = Pick<State, "graph" | "directBuilds" | "messages" | "taskFilePaths" | "workSummary">;

// Never extend the viewer-filtered graph label. When the message is already
// visible, recover the line break flattened by the generated direct task.
export function boardTaskTitles({ graph, directBuilds, messages, taskFilePaths, workSummary }: BoardTitleData) {
  const titles = new Map(graph?.nodes.filter(n => n.kind === "task").map(n => [n.id, n.label]));
  const headlines = new Map<string, string>();
  const loaded = new Map(messages?.map(message => [message.id, message]));
  for (const build of directBuilds ?? []) {
    const task = titles.get(build.taskId);
    const message = loaded.get(build.messageId);
    if (!task?.startsWith("Direct Build: ") || !message || message.conversationId !== build.conversationId) continue;
    const first = message.body.trimStart().split(/\r?\n/, 1)[0].trim().replace(/\s+/g, " ");
    if (first && task.startsWith("Direct Build: " + first + " ")) headlines.set(build.id, first);
  }
  // Other conversations do not load messages. Their owner-visible index
  // may restore a line break, but cannot supply any additional title text.
  if (taskFilePaths) for (const item of workSummary ?? []) {
    if (item.kind !== "direct" || headlines.has(item.id)) continue;
    const index = taskFilePaths[item.id];
    if (index?.headline && index.taskId === item.taskId && matchesOutcome(item, index) &&
        titles.get(item.taskId)?.startsWith("Direct Build: " + index.headline + " ")) {
      headlines.set(item.id, index.headline);
    }
  }
  return { titles, headlines };
}

export function boardTitle(item: WorkSummary, { titles, headlines }: ReturnType<typeof boardTaskTitles>) {
  const task = titles.get(item.taskId);
  if (task && (item.kind === "direct" || item.kind === "discussion")) {
    const title = item.kind === "direct" ? headlines.get(item.id) ?? task.replace(/^Direct Build:\s*/i, "") : task;
    if (title.trim() && title !== "Direct Build") return title;
  }
  return item.title;
}

export function boardRows(state: State) {
  const labels = boardTaskTitles(state);
  const tasks = labels.titles;
  const conversations = new Map(state.conversations?.map(c => [c.id, c.title]));
  const rounds = new Map((state.developmentRounds ?? state.collaboration?.developmentRounds ?? []).map(r => [r.id, r]));
  const builds = new Map(state.directBuilds?.map(build => [build.id, build]));
  const plans = new Map<string, NonNullable<State["collaboration"]>["plans"][number]>();
  for (const plan of state.collaboration?.plans ?? []) {
    if (plan.version > (plans.get(plan.planId)?.version ?? -1)) plans.set(plan.planId, plan);
  }
  const dependencies = new Map<string, string[]>();
  for (const edge of state.graph?.edges ?? []) {
    const source = tasks.get(edge.from);
    if (source && edge.kind === "depends_on") {
      if (!dependencies.has(edge.to)) dependencies.set(edge.to, []);
      dependencies.get(edge.to)!.push(source);
    }
  }
  const jobs = new Map(state.queue?.filter(job => ["queued", "running", "starting"].includes(job.state))
    .map(job => [job.id, job]));
  return (state.workSummary ?? []).map(item => {
    const task = tasks.get(item.taskId);
    const title = boardTitle(item, labels);
    const found = item.kind === "round" ? rounds.get(item.id) : undefined;
    const round = found && matchesOutcome(item, found) ? found : undefined;
    const { label, detail: raw } = workProgressText(item, round);
    const detail = item.kind === "task" && raw === "查看任务关系与历史轮次" ? "" : raw;
    const sources = item.conversations.flatMap(id => {
      const name = conversations.get(id);
      return name ? [{ id, name }] : [];
    });
    const required = dependencies.get(item.taskId) ?? [];
    const job = jobs.get(item.kind === "job" ? item.id : item.jobId ?? "");
    const changes = new Map<string, string>();
    let paths: string[] = [];
    if (item.kind === "direct") {
      const build = builds.get(item.id);
      const index = state.taskFilePaths?.[item.id];
      // Queue-only refreshes may update a row before the next full snapshot.
      if (build && matchesOutcome(item, build) && build.statsAvailable !== false) {
        paths = build.files.map(file => file.path);
        for (const file of build.files) {
          changes.set(file.path, fileChangeText(file));
        }
      } else if (!build && index && matchesOutcome(item, index)) paths = index.paths;
    } else if (round) {
      paths = round.submission?.files.map(file => file.path) ?? round.appliedPaths ?? [];
      for (const file of round.submission?.files ?? []) {
        if (file.operation === "add") changes.set(file.path, "新增");
        if (file.operation === "modify") changes.set(file.path, "修改");
      }
    } else if (item.kind === "plan") {
      paths = plans.get(item.id)?.paths.map(file => file.path) ?? [];
    }
    const fields = [title, task ?? "", item.title, label, raw, groupLabels[item.group], filterLabels[item.group],
      ...sources.map(c => c.name), ...required];
    const search = fields.map(t => t.toLowerCase());
    const checks = round?.checks ?? [];
    const failed = checks.filter(check => check.exitCode !== 0).length;
    const checkSummary = !checks.length ? "" : failed ? `${failed} 项检查未通过` : `${checks.length} 项检查通过`;
    return { item, title, label, detail, required, sources, paths, changes, checkSummary, job, search, key: item.kind + ":" + item.id };
  });
}

export function matchRows(rows: ReturnType<typeof boardRows>, query: string, group?: WorkGroup) {
  const text = query.trim().toLowerCase();
  const path = text.replaceAll("\\", "/");
  return rows.flatMap(row => {
    if (group && row.item.group !== group) return [];
    const matchedPath = text && row.paths.find(file => file.toLowerCase().replaceAll("\\", "/").includes(path));
    if (text && !matchedPath && !row.search.some(field => field.includes(text))) return [];
    return [{ ...row, matchedPath }];
  });
}
