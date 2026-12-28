import { readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { ReviewFile, ReviewSnapshot } from "../contracts/review.ts";
import { DEV_ROUND_CLOSURE_PREFIX, reviewSuccessor } from "../memory/review-links.ts";
import { scanCandidateDirectoryFiles } from "../workspace/apply-verified.ts";
import { conflictFileDiff, directCandidateOperation, reviewDigest, reviewTextDigest } from "../workspace/candidate-diff.ts";
import { inspectCandidate, type CandidateBaseline, type CandidateRecord } from "../workspace/candidates.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import { CollaborationStore } from "./collaboration-store.ts";
import { canonicalJson, CollaborationError, computePlanFingerprint, sha256Hex, type DevelopmentRoundRecord, type PlanVersion } from "./contracts.ts";
import { delegatedRole } from "./delegation-store.ts";
import { parseReviewVerdict } from "./development-loop.ts";

type Scan = ReturnType<typeof scanCandidateDirectoryFiles>;

// A prepared write may already have reached disk even though its receipt has
// not been committed. Missing or malformed receipts must not make it eligible.
function startedApply(store: WorkspaceStore, { kind, id }: ReviewSnapshot) {
  return ["apply_snapshots", "apply_receipts"].some(table => store.hasTable(table) &&
    store.db.prepare(`SELECT 1 FROM ${table} WHERE project=? AND kind=? AND owner=? LIMIT 1`)
      .get(store.projectId, kind, id));
}

function directBinding(store: WorkspaceStore, review: ReviewSnapshot, candidate: CandidateRecord) {
  if (review.state !== "ready" || candidate.operationId.startsWith("delegation-")) return;
  const direct = store.db.prepare(
    "SELECT conversation_id,message_id,role_id,ready_digest FROM direct_builds WHERE project_id=? AND id=? AND candidate_id=? " +
    "AND task_id=? AND round_id=? AND state='ready'",
  ).get(store.projectId, review.id, candidate.candidateId, candidate.taskId, candidate.roundId);
  if (!direct || direct.role_id === delegatedRole) return;
  const message = store.getMessage(String(direct.message_id));
  if (message.conversationId !== direct.conversation_id || message.roleId) return;
  const sealed = candidate.operationId === directCandidateOperation(review.id);
  if ((candidate.operationId.startsWith("direct-build-cand:") && !sealed &&
       candidate.operationId !== "direct-build-cand:" + review.id) ||
      ((sealed || direct.ready_digest !== null) && direct.ready_digest !== review.digest) ||
      review.feedback.some(batch => batch.digest !== review.digest)) return;
  return [message.id, message.conversationId, message.audience, sha256Hex(message.body), direct.role_id];
}

// A candidate ID supplied by a client is not proof that the new copy was
// created from this project version or that it contains only the agreed files.
function freshCandidate(store: WorkspaceStore, id: string, versions: Map<string, string>) {
  const copy = inspectCandidate(store, id);
  if (copy.materialsCleaned || copy.exclusions.length || copy.inputs.length !== versions.size ||
      copy.inputs.some(path => !versions.has(path))) return false;
  const baseline = JSON.parse(readFileSync(copy.baselinePath, "utf8")) as CandidateBaseline;
  if (baseline.entries.length !== versions.size ||
      baseline.entries.some(file => versions.get(file.path) !== file.sha256)) return false;

  function walk(root: string, prefix: string): boolean {
    if (realpathSync.native(root) !== root) return false;
    return readdirSync(root, { withFileTypes: true }).every(entry => {
      if (entry.isSymbolicLink()) return false;
      const path = prefix + entry.name;
      if (entry.isDirectory()) {
        return copy.inputs.some(input => input.startsWith(path + "/")) && walk(join(root, entry.name), path + "/");
      }
      return entry.isFile() && versions.has(path);
    });
  }
  return walk(copy.sourcePath, "") && baseline.entries.every(file =>
    reviewTextDigest(copy.sourcePath, file.path, file.sha256) === file.sha256);
}

function roundBinding(store: WorkspaceStore, review: ReviewSnapshot, candidate: CandidateRecord,
    round: DevelopmentRoundRecord, plan: PlanVersion, scan: Scan, baselineHash: string) {
  const { manifest, submission } = round;
  if ((round.state !== "verified" && round.state !== "apply_conflict") || round.state !== review.state ||
      round.id !== review.id || round.projectId !== store.projectId || round.revision !== review.revision ||
      round.writePermission || round.closure.operationId || round.appliedPaths.length ||
      review.reviewVerdict !== "approved" || !round.reviewResultMessageId ||
      round.manifestHash !== review.manifestHash || sha256Hex(canonicalJson(manifest)) !== round.manifestHash ||
      manifest.baselineSha256 !== baselineHash || manifest.projectId !== store.projectId ||
      manifest.taskId !== candidate.taskId || manifest.roundId !== candidate.roundId ||
      manifest.candidateId !== candidate.candidateId || manifest.planId !== plan.planId ||
      manifest.planVersion !== plan.version || manifest.planFingerprint !== plan.fingerprint ||
      plan.state !== "approved" || plan.candidateId !== candidate.candidateId || plan.taskId !== candidate.taskId ||
      plan.roundId !== candidate.roundId || computePlanFingerprint(plan) !== plan.fingerprint ||
      canonicalJson(manifest.paths) !== canonicalJson(plan.paths) ||
      canonicalJson(manifest.acceptance) !== canonicalJson(plan.acceptance) ||
      canonicalJson(manifest.inputs) !== canonicalJson(plan.inputs)) return;

  // Check the same successful review attempt again, including when this runs
  // inside plan creation after the asynchronous snapshot/plan preparation.
  const row = store.db.prepare(
    "SELECT r.manifest_json,r.submission_json,r.apply_progress_json,m.body FROM development_rounds r " +
    "JOIN run_queue_jobs j ON j.project_id=r.project_id AND j.id=r.review_job_id AND j.state='succeeded' " +
    "JOIN agent_attempts a ON a.project_id=r.project_id AND a.job_id=j.id AND a.attempt=j.attempt " +
    "AND a.session_id=r.review_session_id AND a.state='succeeded' " +
    "JOIN messages m ON m.id=a.result_message_id AND m.agent_session_id=a.session_id " +
    "AND m.agent_turn_id=a.turn_id AND m.agent_attempt=a.attempt AND m.role_id=? AND m.id=? " +
    "WHERE r.project_id=? AND r.id=? AND r.state=? AND r.revision=? AND r.write_permission=0 " +
    "AND r.task_id=? AND r.round_id=? AND r.candidate_id=? AND r.plan_id=? AND r.plan_version=? " +
    "AND r.plan_fingerprint=? AND r.manifest_hash=? " +
    "AND NOT EXISTS (SELECT 1 FROM development_rounds c WHERE c.project_id=r.project_id AND c.parent_round_id=r.id) " +
    "AND NOT EXISTS (SELECT 1 FROM requests WHERE key=?)",
  ).get(manifest.reviewRoleId, round.reviewResultMessageId, store.projectId, round.id, round.state, round.revision,
    candidate.taskId, candidate.roundId, candidate.candidateId, plan.planId, plan.version, plan.fingerprint,
    round.manifestHash, DEV_ROUND_CLOSURE_PREFIX + round.id);
  if (!row || parseReviewVerdict(String(row.body)) !== "approved" ||
      canonicalJson(JSON.parse(String(row.manifest_json))) !== canonicalJson(manifest) ||
      canonicalJson(JSON.parse(String(row.submission_json))) !== canonicalJson(submission)) return;
  if (row.apply_progress_json !== null) {
    const progress = JSON.parse(String(row.apply_progress_json));
    if (!Array.isArray(progress.committedPaths) || progress.committedPaths.length) return;
  }
  const latest = new CollaborationStore(store).getPlan(plan.planId);
  if (latest.version !== plan.version || latest.state !== "approved" || latest.sourceMessageId !== plan.sourceMessageId ||
      latest.fingerprint !== plan.fingerprint || computePlanFingerprint(latest) !== plan.fingerprint) return;

  const paths = new Set(review.files.map(f => f.path));
  if (round.state === "apply_conflict" && (!round.conflicts.length ||
      round.conflicts.some(f => f.reason !== "source_modified" || f.operation !== "modify" || !paths.has(f.path)))) return;
  if (submission?.success !== true || submission.manifestHash !== round.manifestHash ||
      (submission.projectId && submission.projectId !== store.projectId) ||
      submission.files.length !== paths.size || manifest.paths.length !== paths.size ||
      manifest.paths.some(f => f.operation !== "modify" || !paths.has(f.path))) return;
  for (const file of submission.files) {
    const scanned = scan.files.get(file.path);
    if (!paths.delete(file.path) || file.operation !== "modify" || !scanned || scanned.sha256 !== file.sha256 ||
        (file.bytes !== undefined && scanned.bytes !== file.bytes)) return;
  }
  return [plan.fingerprint, plan.sourceMessageId, round.revision, round.reviewResultMessageId];
}

// A conflict enables only a new proposal. Never substitute live bytes for
// review evidence, reopen feedback, or treat a recovery token as write access.
function inspectRecovery(store: WorkspaceStore, review: ReviewSnapshot, candidate: CandidateRecord,
    round: DevelopmentRoundRecord | null, plan: PlanVersion | null, scanned?: Scan,
    newCandidateId?: string) {
  const { kind, id, files, conflicts } = review;
  if (!conflicts.length || !files.length || review.closed || review.supersededByPlanId ||
      review.applyHistory || review.canApply || review.canFeedback || store.workspaceMode !== "read-write" ||
      candidate.materialsCleaned || candidate.projectId !== store.projectId || candidate.candidateId !== review.candidateId ||
      files.some(file => file.status !== "modified" || file.binary || file.truncated)) return;
  try {
    if (startedApply(store, review) || reviewSuccessor(store, kind, id)) return;
    const current = inspectCandidate(store, review.candidateId);
    if (current.materialsCleaned || current.sourcePath !== candidate.sourcePath || current.taskId !== candidate.taskId ||
        current.roundId !== candidate.roundId || current.operationId !== candidate.operationId) return;
    const scan = scanned ?? scanCandidateDirectoryFiles(current.sourcePath);
    if (scan.unsafePaths.length || reviewDigest(kind, id, current, scan, round?.manifestHash) !== review.digest) return;
    const bytes = readFileSync(current.baselinePath);
    const baseline = JSON.parse(bytes.toString("utf8")) as CandidateBaseline;
    const binding = kind === "round" ? round && plan && roundBinding(store, review, current, round, plan, scan, sha256Hex(bytes))
      : !round && !plan && directBinding(store, review, current);
    if (!binding) return;

    const changed = new Set(files.map(f => f.path));
    if (changed.size !== files.length || scan.files.size !== baseline.entries.length) return;
    const paths: string[] = [];
    const versions = new Map<string, string>();
    for (const base of baseline.entries) {
      const after = scan.files.get(base.path);
      if (!after) return;
      if (after.sha256 === base.sha256) continue;
      if (!changed.delete(base.path) || !reviewTextDigest(current.sourcePath, base.path, after.sha256)) return;
      const live = reviewTextDigest(store.root, base.path, null);
      if (!live || live === after.sha256) return;
      versions.set(base.path, live);
      if (live !== base.sha256) paths.push(base.path);
    }
    if (changed.size || !paths.length || paths.length !== conflicts.length || paths.some(path => !conflicts.includes(path))) return;
    for (const input of plan?.inputs ?? []) {
      if (versions.has(input.path)) continue;
      const live = reviewTextDigest(store.root, input.path, null);
      if (!live || scan.files.get(input.path)?.sha256 !== input.hash) return;
      versions.set(input.path, live);
    }
    if (newCandidateId !== undefined &&
        (newCandidateId === current.candidateId || !freshCandidate(store, newCandidateId, versions))) return;
    const token = sha256Hex(canonicalJson(["conflict-recovery-v1", review.digest, review.state, binding, [...versions]]));
    return { recovery: { token, paths }, versions, scan };
  } catch {
    // A missing, unsafe or concurrently changed file leaves ordinary read-only
    // conflict reporting intact. Never return a partial recovery.
    return;
  }
}

export function conflictRecovery(store: WorkspaceStore, review: ReviewSnapshot, candidate: CandidateRecord,
    round: DevelopmentRoundRecord | null, plan: PlanVersion | null, scanned?: Scan,
    newCandidateId?: string): ReviewSnapshot["recovery"] {
  return inspectRecovery(store, review, candidate, round, plan, scanned, newCandidateId)?.recovery;
}

// Owner-only comparison of one explicitly conflicted path. This is not the
// original proposal diff and must never be used to validate review anchors.
export function conflictComparison(store: WorkspaceStore, review: ReviewSnapshot, token: string, path: string,
    candidate: CandidateRecord, round: DevelopmentRoundRecord | null, plan: PlanVersion | null): ReviewFile {
  const stale = () => new CollaborationError("stale_version", "文件已变化或无法完整对比，请刷新审查。");
  if (!review.recovery || token !== review.recovery.token) throw stale();
  if (!review.recovery.paths.includes(path)) throw new CollaborationError("not_found", "该文件不在本次冲突范围内。");
  const inspected = inspectRecovery(store, review, candidate, round, plan);
  if (!inspected || inspected.recovery.token !== token || !inspected.recovery.paths.includes(path)) throw stale();
  const before = inspected.versions.get(path);
  const after = inspected.scan.files.get(path)?.sha256;
  if (!before || !after) throw stale();
  try {
    const file = conflictFileDiff(path, store.root, before, candidate.sourcePath, after);
    if (!file.binary && !file.truncated && file.diff) return file;
  } catch { /* Do not expose filesystem paths or file bytes on errors. */ }
  throw stale();
}
