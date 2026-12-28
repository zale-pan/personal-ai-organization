import type { WorkSummary } from "../../../../../packages/graph/work-summary.ts";
import type { State } from "../../types.ts";
import { workProgressText } from "../../components/reviewMessage.ts";
import { knownDiscussionError } from "../../discussion-status.ts";
import { boardTaskTitles, boardTitle } from "../tasks/boardRows.ts";

export type AwayItem = {
  key: string;
  category: "blocked" | "review" | "attention" | "done";
  title: string;
  label: string;
  detail: string;
  paths: string[];
  work: WorkSummary;
};

// Never persist display text or use the backend's free-form errors as copy.
// A failed round can still have a review link. It needs attention first.
type Notice = [category: AwayItem["category"], code: string, detail: string];
const notices = new Map<string, Notice>([
  ["待核实", ["blocked", "unknown", "运行结果尚未确认，请先核对记录。"]],
  ["待确认中断", ["blocked", "interrupted", "进程已停止，等待确认中断。"]],
  ["写入冲突", ["blocked", "conflict", "请核对冲突文件和已写入范围。"]],
  ["写入未完成", ["blocked", "partial", "仅部分文件已写入，请核对项目。"]],
  ["收尾受阻", ["blocked", "blocked", "请查看收尾详情，确认哪些资源仍被占用。"]],
  ["待修正", ["blocked", "failed", "本轮未完成，请查看执行记录。"]],
  ["修改失败", ["blocked", "failed", "快速修改未完成，请查看原对话。"]],
  ["待采纳", ["review", "review", "独立验收通过，尚未写入项目。"]],
  ["待批准", ["attention", "approve", "方案审核结束，等待你决定是否实施。"]],
  ["待实施", ["attention", "start", "方案已批准，可以开始实施。"]],
  ["待提交验收", ["attention", "submit", "实施已结束，可以提交独立验收。"]],
  ["待验收", ["attention", "verify", "改动已提交，等待独立验收。"]],
  ["讨论待处理", ["attention", "discussion", "请查看讨论记录，决定是否继续。"]],
  ["中断已确认 · 待收尾", ["attention", "close", "本轮收尾后可以重新开始。"]],
  ["已采纳", ["done", "applied", "改动已写入项目。"]],
  ["已收尾", ["done", "closed", "本轮已结束，可以查看执行记录。"]],
  ["已回退", ["done", "reverted", "本次采纳的文件已恢复。"]],
  ["没有文件变更", ["done", "empty", "副本中没有需要采纳的改动。"]],
]);

const order = { blocked: 0, review: 1, attention: 2, done: 4 };
const validId = (id: string) => typeof id === "string" && /^[\w-]{1,128}$/.test(id);

function currentTasks(state: State) {
  const tasks = new Map<string, { work: WorkSummary; fingerprint: string; notice?: Notice; rank: number }>();
  for (const work of state.workSummary ?? []) {
    if (work.kind === "task" || work.supersededByPlanId ||
        !validId(work.taskId) || !validId(work.id)) continue;
    const notice = work.group === "attention" || work.group === "done" ? notices.get(work.label) : undefined;
    if (work.group === "done" && notice?.[0] !== "done") continue;
    if (notice?.[0] === "review" && !work.review) continue;
    const key = "task:" + work.taskId;
    // Active work outranks old history. Ignore queue and streaming updates,
    // but keep the result ID so a replacement round at the same stage counts.
    const rank = notice ? order[notice[0]] : 3;
    const fingerprint = `${work.kind}:${work.id}:${notice?.[1] ?? "active"}`;
    const previous = tasks.get(key);
    if (previous && previous.rank < rank) continue;
    if (previous?.rank === rank) {
      if (previous.work.updatedAt > work.updatedAt) continue;
      if (previous.work.updatedAt === work.updatedAt && previous.fingerprint <= fingerprint) continue;
    }
    tasks.set(key, { work, fingerprint, notice, rank });
  }
  return tasks;
}

export function awaySnapshot(state: State): Record<string, string> {
  // The server reorders live rows as they run. Keep serialized baselines
  // stable so a new timestamp on its own cannot trigger a desktop write.
  const tasks = currentTasks(state);
  return Object.fromEntries([...tasks.keys()].sort().map(key => [key, tasks.get(key)!.fingerprint]));
}

export function awayItems(state: State, before: Record<string, string>): AwayItem[] {
  const changes = [...currentTasks(state)].filter(([key, task]) => task.notice && task.fingerprint !== before[key]);
  if (!changes.length) return [];
  const titles = boardTaskTitles(state);
  const rounds = new Map((state.developmentRounds ?? state.collaboration?.developmentRounds ?? []).map(r => [r.id, r]));
  const builds = new Map(state.directBuilds?.map(b => [b.id, b]));
  const items: AwayItem[] = [];
  for (const [key, { work, notice }] of changes) {
    if (!notice) continue;
    const [category, , hint] = notice;
    let label = work.label;
    let detail = hint;
    let paths: string[] = [];
    if (work.kind === "direct") {
      if (category === "review") detail = "快速修改尚未独立验收，改动仍在副本中。";
      if (work.label === "待核实") detail = "暂时无法核对副本改动。";
      const candidate = builds.get(work.id);
      const build = candidate?.taskId === work.taskId && candidate.updatedAt === work.updatedAt ? candidate : undefined;
      if (work.label === "修改失败") {
        const reason = knownDiscussionError(build?.errorMessage) ?? knownDiscussionError(work.detail);
        if (reason) detail = reason + "。";
      }
      const index = state.taskFilePaths?.[work.id];
      if (work.review && work.label !== "待核实") {
        if (build && build.statsAvailable !== false) {
          paths = build.files.map(file => file.path);
        } else if (!candidate && index?.updatedAt === work.updatedAt) paths = index.paths;
      }
    } else if (work.kind === "round") {
      const round = rounds.get(work.id);
      if (round?.taskId === work.taskId && round.updatedAt === work.updatedAt) {
        if (work.review) paths = round.submission?.files.map(f => f.path) ?? round.appliedPaths ?? [];
        if (work.label === "待修正" && round.state === "failed") {
          ({ label, detail } = workProgressText(work, round));
        }
      }
    }
    items.push({ key, category, title: boardTitle(work, titles), label, detail, paths: [...new Set(paths)], work });
  }
  return items.sort((a, b) => order[a.category] - order[b.category]);
}
