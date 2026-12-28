import { readFileSync } from "node:fs";
import {
  parseReviewDiff, type ReviewDraft, type ReviewFeedback, type ReviewFile, type ReviewFollowUp, type ReviewKind,
  type ReviewRevisionResponse, type ReviewSnapshot,
} from "../contracts/review.ts";
import { workTaskForMessage } from "../graph/conversation-links.ts";
import { truncateUtf8Safe } from "../memory/context.ts";
import { requireCurrentReview, reviewSuccessor } from "../memory/review-links.ts";
import { checkApplyTarget, getApplyHistory } from "../workspace/apply-history.ts";
import { scanCandidateDirectoryFiles } from "../workspace/apply-verified.ts";
import { buildCandidateDiffPreview, reviewDigest, revisionDiff, type AppliedRevision, type SafeFileReadResult } from "../workspace/candidate-diff.ts";
import { getCandidate, type CandidateBaseline } from "../workspace/candidates.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import { CollaborationStore, validateAllowedJsonBody } from "./collaboration-store.ts";
import { checkDelegatedScope } from "./delegation-store.ts";
import {
  CollaborationError, type PlanVersion, requireNonEmptyString, sha256Hex, validatePositiveInt, validateRelativeFilePath,
} from "./contracts.ts";
import { parseReviewVerdict, type DevelopmentLoopController } from "./development-loop.ts";

function feedbackHistory(store: WorkspaceStore, kind: ReviewKind, id: string): ReviewFeedback[] {
  if (!store.hasTable("review_feedback")) return [];
  const rows = store.db.prepare(
    "SELECT payload FROM review_feedback WHERE project_id=? AND kind=? AND owner_id=? ORDER BY rowid",
  ).all(store.projectId, kind, id);
  return rows.map(row => JSON.parse(String(row.payload)) as ReviewFeedback);
}

// Read only the linked batch. The original candidate's files may have been
// cleaned, and the new plan's acceptance IDs may have been reassigned.
function reviewFollowUp(loop: DevelopmentLoopController, collab: CollaborationStore, plan: PlanVersion): ReviewFollowUp | undefined {
  const origin = collab.getReviewOrigin(plan.planId);
  if (!origin) return;
  const { kind, id, requestId, digest, candidateId } = origin;
  const row = loop.store.db.prepare(
    "SELECT payload FROM review_feedback WHERE project_id=? AND kind=? AND owner_id=? AND request_id=?",
  ).get(loop.store.projectId, kind, id, requestId);
  const saved: ReviewFeedback | undefined = row && JSON.parse(String(row.payload));
  if (!saved || saved.digest !== digest || saved.requestId !== requestId || saved.draft.taskId !== plan.taskId ||
      (saved.draft.sourceMessageId ?? null) !== (plan.sourceMessageId ?? null)) {
    throw new CollaborationError("conflict", "返修批次与原始审查记录不一致");
  }
  const { visibility } = saved.draft;
  if (visibility.length && (!plan.visibility.length || plan.visibility.some(role => !visibility.includes(role)))) {
    throw new CollaborationError("forbidden", "返修方案超出原审查可见范围");
  }
  const acceptance = kind === "round" ? loop.getRound(id).manifest.acceptance : [];
  return {
    kind, id, requestId, digest, candidateId, createdAt: saved.createdAt,
    comments: saved.comments.map(({ path, side, line, endLine, text, acceptanceId }) => ({
      path, side, line, endLine, text, acceptanceId,
      assertion: acceptance.find(entry => entry.id === acceptanceId)?.assertion,
    })),
  };
}

export async function readReview(loop: DevelopmentLoopController, kind: ReviewKind, id: string,
    context?: { digest: unknown; paths: ReadonlySet<string>; only?: boolean; appliedRevision?: AppliedRevision;
      onProposed?: (file: SafeFileReadResult, applied?: AppliedRevision) => void }) {
  const store = loop.store;
  const collab = new CollaborationStore(store);
  const round = kind === "round" ? loop.getRound(id) : null;
  const plan = round && collab.getPlan(round.planId, round.planVersion);
  const direct = kind === "direct" && store.hasTable("direct_builds") ? store.db.prepare(
    "SELECT state,candidate_id,message_id,task_id,round_id,role_id FROM direct_builds WHERE project_id=? AND id=?",
  ).get(store.projectId, id) : null;
  if (!round && !direct) throw new CollaborationError("not_found", "未找到指定的审查记录");
  const sourceMessageId = direct ? String(direct.message_id) : plan?.sourceMessageId ?? undefined;
  const source = sourceMessageId ? store.getMessage(sourceMessageId) : null;
  const taskId = round?.taskId ?? (source && workTaskForMessage(store, source.id)) ?? String(direct!.task_id);
  const title = plan?.title ?? source?.body.trim().split(/\r?\n/)[0].slice(0, 60) ?? "快速修改";
  const state = round?.state ?? String(direct!.state);
  const candidateId = round?.candidateId ?? String(direct!.candidate_id);
  const candidate = await getCandidate(store, candidateId);
  checkDelegatedScope(store, candidate);
  const applyHistory = getApplyHistory(store, kind, id);
  // A rollback can remove the stored preimage. A normal file preview can
  // validate the restored original, but it cannot stand in for a receipt here.
  if (context?.onProposed && (state === "applied" || applyHistory) &&
      (context.appliedRevision || applyHistory?.status !== "available")) {
    throw new CollaborationError("stale_version", "采纳记录不完整或已回退，无法对比。");
  }
  const feedback = feedbackHistory(store, kind, id);
  const conflicts = new Set<string>();
  let digest = sha256Hex(JSON.stringify([store.projectId, kind, id, candidateId, "cleaned"]));
  let files: ReviewSnapshot["files"] = [];
  const complete = new Map<string, ReviewFile>();
  if (candidate.materialsCleaned) {
    conflicts.add("候选文件已清理，仅保留历史记录");
  } else {
    const scanned = scanCandidateDirectoryFiles(candidate.sourcePath);
    digest = reviewDigest(kind, id, candidate, scanned, round?.manifestHash);
    if (context && context.digest !== digest) {
      throw new CollaborationError("stale_version", "候选内容已变化，请刷新审查。");
    }
    const baseline = JSON.parse(readFileSync(candidate.baselinePath, "utf8")) as CandidateBaseline;
    const original = new Map(baseline.entries.map(entry => [entry.path, entry.sha256]));
    const preview = await buildCandidateDiffPreview(store, candidateId, {
      includeUnscopedCandidateFiles: true, reviewOwner: { kind, id },
      fullContext: context && {
        paths: context.paths, only: context.only, digest, manifestHash: round?.manifestHash,
        appliedRevision: context.appliedRevision,
        collect(file, proposed, applied) {
          complete.set(file.path, file);
          context.onProposed?.(proposed, applied);
        },
      },
    });
    files = preview.files;
    for (const file of files) {
      // A display-size limit must not mask a real scope, baseline or submission conflict.
      if (file.unavailableReason && !(file.truncated && context?.onProposed)) conflicts.add(file.path);
    }
    if (state !== "applied") {
      for (const path of scanned.unsafePaths) conflicts.add(path);
      const scope = round ? new Set(round.manifest.paths.map(p => p.path)) : null;
      for (const file of files) {
        if (scope && !scope.has(file.path)) conflicts.add(file.path);
        if (!context?.appliedRevision && round?.appliedPaths.includes(file.path)) continue;
        // For the old proposal the legitimate write is the linked revision.
        // Still reject a manual edit or a later overwrite of the adopted file.
        const expected = context?.appliedRevision?.path === file.path
          ? context.appliedRevision.after : original.get(file.path) ?? null;
        try { checkApplyTarget(store, file.path, expected); }
        catch { conflicts.add(file.path); }
      }
      for (const file of round?.submission?.files ?? []) {
        if (scanned.files.get(file.path)?.sha256 !== file.sha256) conflicts.add(file.path);
      }
      if (round && plan && (collab.getPlan(plan.planId).version !== plan.version ||
        store.db.prepare("SELECT 1 FROM development_rounds WHERE project_id=? AND parent_round_id=?").get(store.projectId, id))) {
        conflicts.add("已有更新的方案或修正轮次");
      }
    }
  }
  const reviewResult = round?.reviewResultMessageId && store.getMessage(round.reviewResultMessageId);
  const reviewVerdict = reviewResult ? parseReviewVerdict(String(reviewResult.body)) : null;
  const supersededByPlanId = reviewSuccessor(store, kind, id)?.plan_id;
  const closed = round?.closure.status === "complete";
  const writable = !context?.appliedRevision && store.workspaceMode === "read-write" && !conflicts.size && !supersededByPlanId && !closed;
  const canApply = writable && (direct ? state === "ready" && !applyHistory :
    (state === "verified" || state === "apply_conflict" || state === "applying") && reviewVerdict === "approved");
  const snapshot: ReviewSnapshot = {
    kind, id, candidateId, digest, targetRoot: store.root, state, title, files, supersededByPlanId, closed,
    followUp: plan ? reviewFollowUp(loop, collab, plan) : undefined,
    implementationName: store.getRole(round?.manifest.implementationRoleId ?? String(direct?.role_id))?.name,
    reviewerName: round ? store.getRole(round.manifest.reviewRoleId)?.name : undefined,
    planVersion: round?.planVersion, revision: round?.revision, manifestHash: round?.manifestHash,
    acceptance: round?.manifest.acceptance ?? [],
    checks: (round?.checks ?? []).map(({ id, argv, cwd, exitCode, completedAt }) => ({ id, argv, cwd, exitCode, completedAt })),
    reviewVerdict, conflicts: [...conflicts], canApply,
    canFeedback: writable && !applyHistory && !!files.length && (direct ? state === "ready" :
      (state === "verified" || state === "failed") && !round?.closure.operationId),
    feedback, applyHistory,
  };
  return { snapshot, complete, taskId, sourceMessageId, plan, source, roundId: round?.roundId ?? direct?.round_id };
}

type Review = Awaited<ReturnType<typeof readReview>>;

export async function readReviewRevision(loop: DevelopmentLoopController, id: string, path: string,
    digest: string, previousDigest: string, feedbackId: string): Promise<ReviewRevisionResponse> {
  const current = loop.getRound(id);
  const collab = new CollaborationStore(loop.store);
  const plan = collab.getPlan(current.planId, current.planVersion);
  const origin = reviewFollowUp(loop, collab, plan);
  if (!origin || origin.requestId !== feedbackId || origin.digest !== previousDigest || origin.candidateId === current.candidateId) {
    throw new CollaborationError("stale_version", "返修来源或版本已变化，请刷新审查。");
  }
  // Never accept an arbitrary old round, candidate or file from the client.
  if (!origin.comments.some(note => note.path === path) || !current.manifest.paths.some(entry => entry.path === path) ||
      (origin.kind === "round" && !loop.getRound(origin.id).manifest.paths.some(entry => entry.path === path))) {
    throw new CollaborationError("not_found", "该文件不在本次返修对比范围内。");
  }
  async function proposed(kind: ReviewKind, reviewId: string, expected: string, candidateId: string, appliedRevision?: AppliedRevision) {
    let file: SafeFileReadResult | undefined;
    let applied: AppliedRevision | undefined;
    const { snapshot } = await readReview(loop, kind, reviewId, {
      digest: expected, paths: new Set([path]), only: true, appliedRevision,
      onProposed(value, receipt) { file = value; applied = receipt; },
    });
    if (snapshot.digest !== expected || snapshot.candidateId !== candidateId || !file || snapshot.conflicts.includes(path) ||
        (snapshot.state === "applied" && applied?.path !== path)) {
      throw new CollaborationError("stale_version", "文件已清理或版本已变化，无法对比。");
    }
    return { file, applied };
  }
  const after = await proposed("round", id, digest, current.candidateId);
  const before = await proposed(origin.kind, origin.id, previousDigest, origin.candidateId, after.applied);
  const successor = reviewSuccessor(loop.store, origin.kind, origin.id);
  if (successor?.plan_id !== plan.planId || successor.request_id !== feedbackId || successor.digest !== previousDigest ||
      (after.applied && getApplyHistory(loop.store, "round", id)?.status !== "available")) {
    throw new CollaborationError("stale_version", "返修来源已变化，请刷新审查。");
  }
  return {
    id, kind: "round", candidateId: current.candidateId, digest,
    previous: { kind: origin.kind, id: origin.id, candidateId: origin.candidateId, requestId: feedbackId, digest: previousDigest },
    ...revisionDiff(path, before.file, after.file),
  };
}

function assertCurrent(snapshot: ReviewSnapshot, digest: unknown) {
  if (!digest || digest !== snapshot.digest || !snapshot.canFeedback) {
    throw new CollaborationError("stale_version", "候选内容、原件或轮次状态已变化，请刷新审查后再返修");
  }
}

function validateComments({ snapshot, complete }: Review, raw: unknown): ReviewFeedback["comments"] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 50) {
    throw new CollaborationError("invalid_input", "一次请提交 1 至 50 条批注");
  }
  const files = new Map(snapshot.files.map(file => [file.path, file]));
  return raw.map(item => {
    const c = validateAllowedJsonBody(item, ["path", "side", "line", "endLine", "text", "acceptanceId"], "批注");
    const path = validateRelativeFilePath(c.path, "批注文件");
    const expanded = complete.get(path);
    const file = expanded && !expanded.truncated ? expanded : files.get(path);
    const text = requireNonEmptyString(c.text, "批注内容");
    const side = c.side;
    if (!file || file.binary || (side !== "old" && side !== "new") || text.length > 1000) {
      throw new CollaborationError("invalid_input", "请在可见的文本差异行批注，每条最多 1000 字");
    }
    const line = validatePositiveInt(c.line, "行号", 1, Number.MAX_SAFE_INTEGER);
    const endLine = validatePositiveInt(c.endLine, "结束行", line, Number.MAX_SAFE_INTEGER, line);
    const acceptanceId = c.acceptanceId === undefined ? undefined : requireNonEmptyString(c.acceptanceId, "验收条件");
    if (acceptanceId && !snapshot.acceptance.some(a => a.id === acceptanceId)) {
      throw new CollaborationError("invalid_input", "批注引用了未知验收条件");
    }
    const context = parseReviewDiff(file.diff).filter(row => {
      const n = side === "old" ? row.oldLine : row.newLine;
      return n !== undefined && n >= line && n <= endLine;
    }).map(row => row.text);
    if (context.length !== endLine - line + 1) {
      throw new CollaborationError("invalid_input", "行号超出本次可见差异范围");
    }
    return { path, side, line, endLine, text, acceptanceId, contextHash: sha256Hex(JSON.stringify(context)) };
  });
}

function draftFor(review: Review, requestId: string, comments: ReviewFeedback["comments"]): ReviewDraft {
  const { snapshot, sourceMessageId, taskId, plan, source } = review;
  const { kind, id, title, digest, files } = snapshot;
  const paths = plan?.paths ?? files.map(f => ({ path: f.path, operation:
    f.status === "added" ? "add" as const : f.status === "deleted" ? "delete" as const : "modify" as const }));
  const notes = comments.map((c, i) => [
    String(i + 1) + ". " + c.path, c.side === "new" ? "修改后" : "原文",
    "第 " + c.line + (c.endLine === c.line ? "" : "–" + c.endLine) + " 行",
    c.acceptanceId ? "[" + c.acceptanceId + "]" : "", c.text,
  ].filter(Boolean).join(" "));
  const prior = files.filter(file => file.diff).map(file => file.diff).join("\n");
  const summary = truncateUtf8Safe(prior, 12_288);
  const body = [
    "请按以下批注重新实施并验收。上一版尚未采纳，新副本从项目当前文件开始。",
    "审查版本 " + digest.slice(0, 12), ...notes,
    "\n原始要求", truncateUtf8Safe(plan?.body ?? source?.body ?? title, 4096),
    "\n上一版差异（供参考）", summary,
    summary !== prior || files.some(file => file.truncated || file.binary) ? "差异未完整展示，请核对相关文件。" : "",
  ].filter(Boolean).join("\n");
  return {
    reviewSource: { kind, id, digest, requestId }, sourceMessageId, taskId,
    title: ("返修 · " + title).slice(0, 80), body, paths,
    references: plan?.inputs.map(f => f.path).filter(path => !paths.some(p => p.path === path)) ?? [],
    acceptance: plan ? plan.acceptance.map(a => a.assertion) : ["[独立审查] 逐条核对本次批注，确认原始要求仍满足"],
    visibility: plan?.visibility ?? source?.audience ?? [],
  };
}

export async function saveFeedback(loop: DevelopmentLoopController, kind: ReviewKind, id: string,
    input: Record<string, unknown>): Promise<ReviewFeedback> {
  const store = loop.store;
  store.assertWritable("saveFeedback");
  const requestId = requireNonEmptyString(input.requestId, "requestId");
  if (requestId.length > 128) throw new CollaborationError("invalid_input", "批注请求标识过长");
  const raw = input.comments;
  const paths = new Set<string>();
  if (Array.isArray(raw) && raw.length <= 50) {
    for (const note of raw) if (typeof note?.path === "string") paths.add(note.path);
  }
  const review = await readReview(loop, kind, id, { paths, digest: input.digest });
  assertCurrent(review.snapshot, input.digest);
  const { digest } = review.snapshot;
  const comments = validateComments(review, raw);
  return new CollaborationStore(store).withTx(() => {
    requireCurrentReview(store, kind, id);
    // Older and restored workspaces need no migration. Only a valid first
    // submission creates this table, in the same transaction as its payload.
    store.db.exec("CREATE TABLE IF NOT EXISTS review_feedback (" +
      "project_id TEXT NOT NULL,kind TEXT NOT NULL,owner_id TEXT NOT NULL,request_id TEXT NOT NULL," +
      "payload TEXT NOT NULL,PRIMARY KEY(project_id,kind,owner_id,request_id))");
    const previous = store.db.prepare(
      "SELECT payload FROM review_feedback WHERE project_id=? AND kind=? AND owner_id=? AND request_id=?",
    ).get(store.projectId, kind, id, requestId);
    if (previous) {
      const saved = JSON.parse(String(previous.payload)) as ReviewFeedback;
      if (saved.digest !== digest || JSON.stringify(saved.comments) !== JSON.stringify(comments)) {
        throw new CollaborationError("conflict", "该请求已提交过其他批注");
      }
      return saved;
    }
    const result = { requestId, digest, comments, createdAt: new Date().toISOString(), draft: draftFor(review, requestId, comments) };
    store.db.prepare("INSERT INTO review_feedback(project_id,kind,owner_id,request_id,payload) VALUES(?,?,?,?,?)")
      .run(store.projectId, kind, id, requestId, JSON.stringify(result));
    return result;
  });
}

export async function checkFeedbackSource(loop: DevelopmentLoopController, body: Record<string, unknown>) {
  const ref = validateAllowedJsonBody(body.reviewSource, ["kind", "id", "requestId", "digest"], "返修来源");
  if (ref.kind !== "round" && ref.kind !== "direct") throw new CollaborationError("invalid_input", "未知返修来源");
  const { snapshot, roundId } = await readReview(loop, ref.kind, requireNonEmptyString(ref.id, "审查标识"));
  const successor = reviewSuccessor(loop.store, snapshot.kind, snapshot.id);
  if (successor) {
    const original = new CollaborationStore(loop.store).getPlan(successor.plan_id, 1);
    if (successor.digest !== ref.digest || successor.request_id !== ref.requestId || original.requestId !== body.requestId) {
      throw new CollaborationError("stale_version", "本次审查已创建返修方案");
    }
  } else {
    assertCurrent(snapshot, ref.digest);
  }
  const saved = snapshot.feedback.find(f => f.requestId === ref.requestId && f.digest === ref.digest);
  if (!saved || body.candidateId === snapshot.candidateId || body.sourceMessageId !== saved.draft.sourceMessageId) {
    throw new CollaborationError("conflict", "返修需保留批注来源并创建新的候选副本");
  }
  const visibility = saved.draft.visibility;
  if (visibility.length && (!Array.isArray(body.visibility) || !body.visibility.length ||
      body.visibility.some(roleId => !visibility.includes(roleId)))) {
    throw new CollaborationError("forbidden", "返修不能扩大原审查的可见范围");
  }
  if (body.taskId !== saved.draft.taskId || body.roundId === roundId) {
    throw new CollaborationError("conflict", "返修需在原任务中追加轮次");
  }
  return saved.draft.reviewSource;
}
