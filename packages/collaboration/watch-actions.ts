import { createHash } from "node:crypto";
import type { WatchPendingItem, WatchPlanRef, WatchScope, WatchTarget } from "../contracts/watch.ts";
import { delegationDigests, safeText } from "../execution/delegation-model/files.ts";
import { unsupportedReason } from "../execution/execution-preview.ts";
import { reviewSuccessors } from "../memory/review-links.ts";
import { getApplyHistory } from "../workspace/apply-history.ts";
import { readReview } from "./review-workflow.ts";
import { computePlanFingerprint, type DevelopmentRoundRecord as Round, type PlanVersion as Plan } from "./contracts.ts";
import type { DevelopmentLoopController as Loop } from "./development-loop.ts";

type Work = Omit<WatchPendingItem, "reason" | "at">;
type Entry = { target: WatchTarget; work?: Work; plan?: Plan; round?: Round; declined?: boolean };
type Step = [detail: string, operation?: "approve" | "freeze" | "dispatch" | "submit" | "verify"];

function title(raw: string) {
  // Task titles are user content. Never forward paths, secrets, message bodies,
  // review text or diagnostic output to the supervising model.
  try {
    safeText(raw);
    if (raw && raw.length <= 120 && !/[\\/\r\n]|(?:[\w.-]+\.[a-z0-9]{1,12}\b)|@|[\w-]{32,}/i.test(raw)) return raw;
  } catch { /* redact */ }
  return "项目任务";
}

function token(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

// Use the same bounded description in the local log and the model's next
// snapshot. Only the verifier writes these exact verdicts after binding a
// successful review to its session. Never copy raw diagnostics or a reply.
function failureDetail(round: Round): string {
  if (!round.submission && !round.reviewJobId) {
    if (round.state === "unknown") return "实施结果不明确，请先核对运行记录。";
    if (round.jobState === "cancelled") return "实施已取消，请核对任务进度。";
    if (round.jobState === "timed_out") return "实施超时，请核对运行记录。";
    return "实施没能完成，请检查成员连接或运行记录。";
  }
  if (round.state === "unknown") return "验收结果不明确，请先核对运行记录。";
  if (round.checks.some(check => check.exitCode !== 0)) return "自动化检查未通过，请查看验收记录。";
  if (round.reviewJobId) {
    if (round.failureReason === "independent review explicitly rejected candidate (REVIEW REJECTED)") {
      return "审核人明确拒绝了这次修改，请查看审核意见。";
    }
    if (round.failureReason === "independent review did not produce an explicit REVIEW APPROVED decision") {
      return "审核人未给出明确结论，请查看审核意见。";
    }
  }
  return "验收没能完成，请检查成员连接或运行记录。";
}

function nextStep(loop: Loop, plan: Plan, round: Round | undefined, busy: boolean, declined: boolean): Step {
  if (declined) return ["存在已拒绝的命令或文件审批，请人工检查范围并调整方案。"];
  if (round) {
    switch (round.state) {
      case "verified": return ["独立验收通过，等待用户检查并采纳。"];
      case "applying": return ["用户正在采纳。"];
      case "applied": return ["已采纳。"];
      case "failed": case "unknown": return [failureDetail(round)];
      case "apply_conflict": return ["采纳时遇到冲突，请先核对本地文件。"];
      case "verifying": return ["正在独立验收。"];
      case "dispatched": case "running":
        if (round.jobState !== "succeeded") return [["queued", "running", "starting"].includes(round.jobState ?? "")
          ? "实施任务正在执行或排队。" : "实施结果不明确，请人工检查。"];
    }
  }
  if (plan.state === "draft") return ["方案草稿尚未送审，请用户确认。"];
  if (plan.state === "rejected") return ["方案已驳回。"];
  if (plan.state === "review_pending") return ["正在审核方案。"];
  const blocked = planBlocker(loop, plan, round);
  if (blocked) return blocked;
  if (busy) return ["项目队列仍有任务，请等待前序工作完成。"];
  if (!round && plan.state === "awaiting_user") return ["方案已独立审核，可以批准。", "approve"];
  if (plan.state !== "approved" || plan.decision !== "approve") return ["方案尚未批准。"];
  if (!round) return ["方案已批准，可以固定范围。", "freeze"];
  if (round.state === "frozen") return ["范围已固定，可以派发实施。", "dispatch"];
  if (round.state === "submitted") return ["实施结果已提交，可以独立验收。", "verify"];
  if (round.jobState === "succeeded" && (round.state === "running" || round.state === "dispatched")) {
    return ["实施已完成，可以提交验收。", "submit"];
  }
  return ["请人工检查当前进度。"];
}

// A plan can be enrolled during review, but only a completed independent
// review can offer an approval action in nextStep.
function planBlocker(loop: Loop, plan: Plan, round?: Round): [string] | undefined {
  if (loop.store.workspaceMode !== "read-write") return ["项目为只读。"];
  if (plan.visibility.length) return ["受限任务请用户自行处理。"];
  if ((plan.state !== "review_pending" && !plan.reviewResultMessageId) ||
      !plan.reviewDiscussionId || !plan.reviewRequestId) return ["需人工检查方案审核意见。"];
  if (plan.state === "awaiting_user") {
    const lines = plan.reviewBrief?.trimEnd().split(/\r?\n/) ?? [];
    if (lines.at(-2) !== "USER CONFIRMATION: NONE" || lines.at(-1) !== "PLAN REVIEW APPROVED" ||
        lines.length < 3 || !lines.slice(0, -2).join("").trim() ||
        lines.slice(0, -2).some(line => /USER CONFIRMATION:|PLAN REVIEW|REVIEW REJECTED/i.test(line))) {
      return ["审核人尚未明确同意推进，请先核对审核意见。"];
    }
  }
  const config = loop.collabStore.getConfig();
  const impl = config.implementationRoleId && loop.store.getRole(config.implementationRoleId);
  const reviewer = config.reviewRoleId && loop.store.getRole(config.reviewRoleId);
  if (!impl || !reviewer || impl.id === reviewer.id || plan.configRevision !== config.revision ||
      unsupportedReason(impl, "implementation") || unsupportedReason(reviewer, "verification")) {
    return ["请核对实施成员和独立审核成员的配置，并重新审核。"];
  }
  const configured = (backend: string) => {
    switch (backend) {
      case "openai-api": return loop.openAiApiBackend;
      case "deepseek-api": return loop.deepSeekApiBackend;
      case "deepseek-harness": return loop.dshBackend;
      case "agy": return loop.agyBackend;
      case "codex-app-server": return loop.codexBackend;
      default: return null;
    }
  };
  if (!configured(impl.backend) || !configured(reviewer.backend)) return ["请检查成员后端是否已接入。"];
  const manifest = round?.manifest;
  if (!plan.acceptance.length || plan.acceptance.some(a =>
      !a.assertion.startsWith("[独立审查] ") || !a.assertion.slice("[独立审查] ".length).trim()) ||
      round?.commands.length || manifest?.commands.length) return ["只能托管由独立成员验收、无需执行外部命令的方案。"];
  if (manifest && (manifest.projectId !== loop.store.projectId || manifest.taskId !== plan.taskId ||
      manifest.planId !== plan.planId || manifest.planVersion !== plan.version || manifest.planFingerprint !== plan.fingerprint ||
      manifest.configRevision !== config.revision || manifest.implementationRoleId !== impl.id || manifest.reviewRoleId !== reviewer.id ||
      JSON.stringify(manifest.paths) !== JSON.stringify(plan.paths) || JSON.stringify(manifest.inputs) !== JSON.stringify(plan.inputs) ||
      JSON.stringify(manifest.acceptance) !== JSON.stringify(plan.acceptance))) return ["执行范围已变化，请人工核对。"];
  try {
    const paths = [...new Set([...plan.paths, ...plan.inputs].map(file => file.path))];
    const original = delegationDigests(loop.store.root, paths);
    if (!plan.inputs.length || !plan.paths.length || plan.inputs.some(file => original[file.path] !== file.hash) ||
        plan.paths.some(file => file.operation === "add" ? original[file.path] !== null :
          file.operation !== "modify" || !plan.inputs.some(input => input.path === file.path))) {
      return ["原文件或逐文件授权已变化，请重新核对方案。"];
    }
    if (!round || round.state === "frozen") loop.collabStore.verifyPlanBindingsCurrent(plan);
  } catch {
    return ["文件超出可跟进的文本范围或已变化，请人工核对。"];
  }
}

function latestPlans(loop: Loop) {
  const latest = new Map<string, Plan>();
  for (const plan of loop.collabStore.listPlans()) {
    if ((latest.get(plan.planId)?.version ?? -1) < plan.version) latest.set(plan.planId, plan);
  }
  return [...latest.values()];
}

function pinnedPlan(loop: Loop, ref: WatchPlanRef) {
  const plan = loop.collabStore.listPlans(undefined, ref.planId).at(-1);
  if (plan && plan.planId === ref.planId && plan.version === ref.version &&
      plan.fingerprint === ref.fingerprint && computePlanFingerprint(plan) === ref.fingerprint &&
      loop.store.hasTask(plan.taskId)) return plan;
}

// Never follow a successor, a different plan on the same task or a newer
// version. The optional title is only a local display label, never authority.
export function inspectPlanWatch(loop: Loop, ref: WatchPlanRef, taskId?: string) {
  const plan = pinnedPlan(loop, ref);
  const stop = (message: string) => ({ status: "stopped" as const, message });
  if (!plan || (taskId !== undefined && plan.taskId !== taskId)) {
    return stop("这版方案已更新或失效。请打开最新方案重新安排。");
  }
  if (plan.visibility.length) return stop("受限方案不能托管，请自行处理。");
  if (plan.state === "draft") return stop("方案尚未完成送审，请检查审核进度后重新安排。");
  if (plan.state === "rejected") return stop("这版方案已驳回，无需继续跟进。");
  const rounds = loop.listRounds().filter(r => r.planId === plan.planId && r.planVersion === plan.version);
  const round = rounds[0];
  if (taskId === undefined && (round || plan.state === "approved")) return stop("这版方案已经批准，请查看项目任务。");
  if (round) {
    if (rounds.length !== 1 || round.taskId !== plan.taskId || round.planFingerprint !== ref.fingerprint ||
        reviewSuccessors(loop.store).has("round:" + round.id)) {
      return stop("这次任务已另外安排，原方案的托管已结束。");
    }
    if (round.state === "applied") return { status: "done" as const, message: "你已采纳这版修改，跟进完成。" };
    if (round.closure.status === "complete") return stop("这版修改已收尾，跟进已结束。");
  }
  if (!round || ["frozen", "submitted"].includes(round.state)) {
    const issue = planBlocker(loop, plan, round);
    if (issue) return stop(issue[0]);
  }
  return { status: "current" as const, taskId: plan.taskId, taskTitle: plan.title, state: round?.state ?? plan.state };
}

export function resolveWatchScope(loop: Loop, scope: WatchScope): WatchScope | undefined {
  if (scope.plan) {
    const plan = pinnedPlan(loop, scope.plan);
    if (!plan || plan.taskId !== scope.taskId || plan.visibility.length) return;
    return { taskId: plan.taskId, taskTitle: plan.title, plan: scope.plan };
  }
  if (scope.taskId === undefined && scope.taskTitle === undefined) return {};
  const plans = latestPlans(loop);
  const selected = loop.store.listTasks().filter(task =>
    (scope.taskId === undefined || scope.taskId === task.id) &&
    (scope.taskTitle === undefined || task.title === scope.taskTitle ||
      plans.some(p => p.taskId === task.id && p.title === scope.taskTitle)));
  return selected.length === 1 ? { ...scope, taskId: selected[0].id } : undefined;
}

// Only collect state codes, never approval payloads, logs, draft bodies,
// inferred chat titles, absolute paths or free-form failure messages.
function observations(loop: Loop, taskId: string | undefined, rounds: Round[], plans: Plan[],
    jobs: ReturnType<Loop["queue"]["list"]>, successors: Map<string, string>) {
  const records: Entry[] = [];
  const represented = new Set<string>();
  const handled = new Set(rounds.flatMap(r => [r.jobId, r.reviewJobId]));
  const include = (id: string) => taskId === undefined || id === taskId;
  const tasks = new Set(loop.store.listTasks().map(task => task.id));
  const linked = new Set<string>();
  const observe = (task: string, type: string, id: string, state: string, detail: string,
      kind?: Work["kind"], updatedAt?: string) => {
    if (!include(task)) return;
    represented.add(task);
    const work = kind && (tasks.has(task) || kind === "direct") ? { kind, id, taskId: task, updatedAt } : undefined;
    records.push({ work, target: {
      id: token(loop.store.projectId, type, id, task, state, updatedAt), title: type, state, detail, actions: [],
    } });
  };
  if (loop.store.hasTable("direct_builds")) {
    const builds = loop.store.db.prepare(
      "SELECT d.id, d.task_id, d.job_id, d.state, d.updated_at, m.audience FROM direct_builds d " +
      "LEFT JOIN messages m ON m.id=d.message_id WHERE d.project_id=? ORDER BY d.id")
      .all(loop.store.projectId) as Array<{id: string; task_id: string; job_id: string | null; state: string;
        updated_at: string; audience: string | null}>;
    for (const build of builds) {
      handled.add(build.job_id);
      linked.add(build.task_id);
      if (successors.has("direct:" + build.id)) continue;
      const detail = build.state === "running" ? "正在修改。" : build.state === "ready" ? "待用户检查并采纳。" :
        build.state === "failed" ? "快速修改失败，请用户检查。" : undefined;
      if (detail) observe(build.task_id, "快速修改", build.id, build.state, detail,
        build.audience === "" ? "direct" : undefined, build.updated_at);
    }
  }
  const reviews = new Set(plans.map(plan => plan.reviewDiscussionId));
  for (const discussion of loop.collabStore.listDiscussions()) {
    linked.add(discussion.taskId);
    for (const step of discussion.steps ?? []) handled.add(step.jobId);
    if (reviews.has(discussion.id) || ["completed", "cancelled"].includes(discussion.state)) continue;
    const progressing = ["prepared", "running"].includes(discussion.state);
    observe(discussion.taskId, "讨论", discussion.id, discussion.state,
      progressing ? "正在讨论。" : "讨论已暂停或受阻，请人工检查。",
      discussion.visibility.length ? undefined : "discussion", discussion.updatedAt);
  }
  const pending = new Set<string>();
  for (const approval of loop.providerStore.listApprovals("pending")) {
    const job = jobs.find(job => job.id === approval.jobId);
    if (!job && taskId !== undefined) continue;
    if (job) pending.add(job.id);
    observe(job?.taskId ?? "", "待审批", approval.id, "pending", "成员请求用户审批，请人工检查。");
  }
  for (const job of jobs) {
    if (handled.has(job.id) || pending.has(job.id) || ["succeeded", "cancelled"].includes(job.state) ||
        (job.state === "interrupted_unknown" && loop.queue.isUnknownAcknowledged(job.id))) continue;
    const running = ["running", "queued", "starting"].includes(job.state);
    observe(job.taskId, "项目队列", job.id, job.state, running ? "正在执行或排队。" : "任务异常，请核对执行状态。",
      running || job.state === "interrupted_unknown" ? "job" : undefined);
  }
  return { records, represented, linked };
}

function entries(loop: Loop, scope: WatchScope): Entry[] {
  const resolved = resolveWatchScope(loop, scope);
  if (!resolved) return [];
  const plans = latestPlans(loop);
  const selected = loop.store.listTasks().filter(task => !resolved.taskId || task.id === resolved.taskId);
  const rounds = loop.listRounds();
  const parents = new Set(rounds.map(r => r.parentRoundId));
  const jobs = loop.queue.list();
  const successors = reviewSuccessors(loop.store);
  const { records, represented, linked } = observations(loop, resolved.taskId, rounds, plans, jobs, successors);
  const busy = jobs.some(job => ["queued", "running", "starting"].includes(job.state));
  const denied = new Set(loop.providerStore.listApprovals("decided")
    .filter(a => a.decision !== "accept").map(a => a.jobId));
  for (const task of selected) {
    const work = plans.filter(p => p.taskId === task.id);
    if (!work.length && !represented.has(task.id)) {
      const work: Work | undefined = linked.has(task.id) ? undefined : { kind: "task", id: task.id, taskId: task.id };
      records.push({ work, target: { id: token(loop.store.projectId, task.id, task.state), title: title(task.title),
        state: task.state, detail: "尚无可自动推进的方案。", actions: [] } });
    }
    for (const plan of work) {
      const active = rounds.filter(r => r.planId === plan.planId && r.planVersion === plan.version && !parents.has(r.id));
      const round = active[0];
      if (round && successors.has("round:" + round.id)) continue;
      const declined = [round?.jobId, round?.reviewJobId].some(id => id && denied.has(id));
      const [detail, operation] = active.length > 1 ? ["存在多个执行轮次，请人工核对。"] : nextStep(loop, plan, round, busy, declined);
      const state = round?.state ?? plan.state;
      const work: Work | undefined = active.length > 1 || plan.visibility.length ||
        (round && (round.taskId !== task.id || round.planFingerprint !== plan.fingerprint)) ? undefined :
        { kind: round ? "round" : "plan", id: round?.id ?? plan.planId, taskId: task.id,
          updatedAt: round?.updatedAt ?? plan.updatedAt };
      const id = token(loop.store.projectId, task.id, plan.planId, plan.version, plan.revision, plan.fingerprint,
        round?.id, round?.revision, round?.manifestHash, round?.jobState, state, detail, work);
      records.push({ plan, round, work, declined, target: {
        id, state, detail, title: plan.visibility.length ? "受限任务" : title(plan.title),
        actions: operation ? [operation] : [],
      } });
    }
  }
  const ref = resolved.plan;
  if (ref) return records.filter(({ plan }) => plan?.planId === ref.planId && plan.version === ref.version &&
    plan.fingerprint === ref.fingerprint && plan.taskId === resolved.taskId);
  return records;
}

export function collectWatchTargets(loop: Loop, scope: WatchScope = {}): WatchTarget[] {
  return entries(loop, scope).map(entry => entry.target);
}

// Only a reviewed, independent round may wait for the owner while work
// continues. A missing binding, approval or unknown file scope fails closed.
function independentRounds(loop: Loop, records: Entry[]) {
  const eligible = new Set<string>();
  const none = new Set<string>();
  if (!records.some(r => r.round?.state === "verified") || !loop.store.hasTable("task_dependencies") ||
      loop.store.listTaskDependencies().length || loop.store.workspaceMode !== "read-write") return none;
  const tasks = new Set<string>();
  const scopes = new Set<string>();
  for (const { target, work, plan, round, declined } of records) {
    if (target.state === "applied" || target.state === "rejected") continue;
    if (!work || declined || tasks.has(work.taskId)) return none;
    tasks.add(work.taskId);
    if (work.kind === "task" && target.state === "draft") continue;
    if (!plan || !plan.paths.length || plan.visibility.length || round?.commands.length ||
        round?.manifest.commands.length || round?.conflicts.length || round?.appliedPaths.length ||
        (round && (round.closure.status !== "pending" || round.closure.operationId ||
          round.manifest.planFingerprint !== plan.fingerprint || round.manifest.taskId !== work.taskId ||
          JSON.stringify(round.manifest.paths) !== JSON.stringify(plan.paths) ||
          JSON.stringify(round.manifest.inputs) !== JSON.stringify(plan.inputs)))) return none;
    // Inputs count too. A task cannot safely read another one's pending output.
    const files = new Set([...plan.paths, ...plan.inputs].map(file => file.path.normalize("NFC").toLowerCase()));
    for (const file of files) {
      if ([...scopes].some(other => other === file || other.startsWith(file + "/") || file.startsWith(other + "/"))) return none;
      scopes.add(file);
    }
    if (round?.state === "verified") {
      if (!round.reviewJobId || !round.reviewSessionId || !round.submission?.files.length ||
          getApplyHistory(loop.store, "round", round.id)) return none;
      eligible.add(target.id);
    } else if (!target.actions.length &&
      !["draft", "review_pending", "dispatched", "running", "verifying"].includes(target.state)) return none;
  }
  return eligible;
}

export function watchBoard(loop: Loop, scope: WatchScope) {
  const records = entries(loop, scope);
  const links = new Map<string, Work>();
  for (const { target, work } of records) {
    if (work && !["applied", "rejected", "done", "completed", "cancelled"].includes(target.state)) {
      links.set(target.id, work);
    }
  }
  return {
    targets: records.map(entry => entry.target), links,
    verified: records.filter(r => r.round?.state === "verified").map(r => r.target.id),
    independent: scope.taskId || scope.taskTitle ? new Set<string>() : independentRounds(loop, records),
  };
}

// Reuse the same evidence as the actual review screen before parking a
// handoff, and again before any write while the handoff remains outstanding.
export async function pendingReviewDigest(loop: Loop, work: Work) {
  if (work.kind !== "round") return;
  try {
    const { snapshot, taskId } = await readReview(loop, "round", work.id);
    if (taskId === work.taskId && snapshot.state === "verified" && snapshot.canApply &&
        !snapshot.applyHistory && snapshot.files.length) return snapshot.digest;
  } catch { /* no trustworthy handoff */ }
}

export async function executeWatchAction(loop: Loop, target: WatchTarget, operation: string, requestId: string,
    guard: () => void): Promise<string> {
  guard();
  const entry = entries(loop, {}).find(e => e.target.id === target.id);
  if (!entry?.plan || !target.actions.includes(operation) || !entry.target.actions.includes(operation)) {
    throw new Error("任务版本或可执行操作已变化，请重新检查。");
  }
  const { plan, round } = entry;
  guard();
  if (operation === "approve") {
    loop.collabStore.decidePlan(plan.planId, {
      requestId, version: plan.version, fingerprint: plan.fingerprint, expectedRevision: plan.revision,
      decision: "approve", reason: "由用户授权的项目助手批准已审核方案。",
    }, "watch");
    return "已代你批准方案。";
  }
  if (operation === "freeze") {
    await loop.freezeRound({ requestId, planId: plan.planId, version: plan.version, fingerprint: plan.fingerprint, commands: [] });
    return "已确认要改哪些文件、如何验收。";
  }
  if (!round) throw new Error("找不到执行轮次。");
  const action = { requestId, expectedRevision: round.revision, manifestHash: round.manifestHash };
  if (operation === "dispatch") {
    const updated = await loop.dispatchRound(round.id, action);
    if (updated.state === "failed" || updated.state === "unknown") return failureDetail(updated);
    return updated.jobState === "succeeded" ? "修改已完成，准备提交验收。" : "任务已交给实施成员，请查看进度。";
  }
  if (operation === "submit") {
    const updated = await loop.submitRound(round.id, action);
    return updated.state === "submitted" ? "修改已提交，等待验收。" : "未能提交修改，请检查结果。";
  }
  if (operation === "verify") {
    const updated = await loop.verifyRound(round.id, action);
    if (updated.state === "verified") return "验收通过。请查看改动，决定是否采纳。";
    if (updated.state === "failed" || updated.state === "unknown") return failureDetail(updated);
    return "尚未得到验收结果，请查看任务进度。";
  }
  throw new Error("不支持此操作。");
}
