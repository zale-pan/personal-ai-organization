import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { CodexBackend } from "../execution/codex-backend.ts";
import {
  CODEX_BACKEND_ID,
  CODEX_BACKEND_VERSION,
  extractStructuredFileChangeItems,
  pathEqualsCaseAware,
} from "../execution/codex-protocol.ts";
import { AGY_BACKEND_ID, AGY_BACKEND_VERSION } from "../execution/agy-backend.ts";
import { DSH_BACKEND_ID, DSH_BACKEND_VERSION } from "../execution/dsh-backend.ts";
import { MODEL_API_BACKEND_VERSION } from "../execution/model-api-backend.ts";
import {
  computeMemberConfigFingerprint,
  DEEPSEEK_API_BACKEND_ID,
  OPENAI_API_BACKEND_ID,
  validateRoleBackendConfig,
  type BackendCapabilityEntry,
} from "../execution/role-backends.ts";
import { MAX_AGENT_PROMPT_UTF8_BYTES, ProviderStore } from "../execution/provider-store.ts";
import type { RunQueue } from "../execution/run-queue.ts";
import { truncateUtf8Safe } from "../memory/context.ts";
import { scanCandidateDirectoryFiles } from "../workspace/apply-verified.ts";
import { buildCandidateDiffPreview, type CandidateDiffStatus } from "../workspace/candidate-diff.ts";
import {
  createSnapshotCandidate,
  getCandidate,
  WorkspaceError,
  type CandidateBaseline,
} from "../workspace/candidates.ts";
import {
  assertContained,
  DEFAULT_CONVERSATION_ID,
  type Message,
  type Role,
  type WorkspaceStore,
} from "../workspace/project-store.ts";
import { CollaborationError } from "./contracts.ts";
import { draftRound, draftTask } from "./drafts.ts";

export type DirectBuildState = "running" | "ready" | "applied" | "discarded" | "failed";

export interface DirectBuildFileStat {
  path: string;
  status: CandidateDiffStatus;
  additions: number;
  deletions: number;
}

export interface DirectBuildRecord {
  id: string;
  projectId: string;
  conversationId: string;
  messageId: string;
  roleId: string;
  roleName: string;
  candidateId: string;
  taskId: string;
  roundId: string;
  jobId: string | null;
  state: DirectBuildState;
  summaryMessageId: string | null;
  errorMessage: string | null;
  changedFilesCount: number;
  files: DirectBuildFileStat[];
  createdAt: string;
  updatedAt: string;
}

export interface StartDirectBuildInput {
  store: WorkspaceStore;
  queue: RunQueue;
  codexBackend?: CodexBackend | null;
  capabilities: BackendCapabilityEntry[];
  message: Message;
  role: Role;
  onStateChanged?: (reason: string) => void;
}

const FORBIDDEN_TOP_LEVEL = new Set([".git", ".personal-agent", "node_modules"]);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const activeDrivers = new Map<string, Promise<void>>();

function nowIso(): string {
  return new Date().toISOString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function effectiveRoleBackend(role: Pick<Role, "backend" | "agentConfig">): string {
  const b = typeof role.backend === "string" && role.backend.trim().length > 0 ? role.backend.trim() : "";
  if (b && b !== "none") return b;
  const legacy = typeof role.agentConfig === "string" && role.agentConfig.trim().length > 0 ? role.agentConfig.trim() : "";
  if (legacy && legacy !== "none") return legacy;
  return "none";
}

function backendVersionFor(backendId: string): string {
  switch (backendId) {
    case CODEX_BACKEND_ID:
      return CODEX_BACKEND_VERSION;
    case AGY_BACKEND_ID:
      return AGY_BACKEND_VERSION;
    case DSH_BACKEND_ID:
      return DSH_BACKEND_VERSION;
    case OPENAI_API_BACKEND_ID:
    case DEEPSEEK_API_BACKEND_ID:
      return MODEL_API_BACKEND_VERSION;
    default:
      return "1";
  }
}

export function selectDirectBuildRole(roles: Role[], mentions: string[] = []): Role | null {
  const byId = new Map(roles.map((r) => [r.id, r]));
  // 1. First mentioned role that exists and has backend !== "none"
  for (const mentionId of mentions) {
    const role = byId.get(mentionId);
    if (role && effectiveRoleBackend(role) !== "none") {
      return role;
    }
  }
  // 2. First implementation role with backend !== "none" (preferring codex-app-server / agy)
  const implRoles = roles.filter((r) => r.kind === "implementation" && effectiveRoleBackend(r) !== "none");
  if (implRoles.length > 0) {
    const preferredCodex = implRoles.find((r) => effectiveRoleBackend(r) === CODEX_BACKEND_ID);
    if (preferredCodex) return preferredCodex;
    const preferredAgy = implRoles.find((r) => effectiveRoleBackend(r) === AGY_BACKEND_ID);
    if (preferredAgy) return preferredAgy;
    return implRoles[0];
  }
  // 3. First role with backend !== "none"
  const anyConfigured = roles.find((r) => effectiveRoleBackend(r) !== "none");
  return anyConfigured ?? null;
}

export function recoverInterruptedDirectBuilds(store: WorkspaceStore): void {
  if (store.workspaceMode === "restored-read-only" || !store.hasTable("direct_builds")) {
    return;
  }
  const ts = nowIso();
  store.db
    .prepare(
      "UPDATE direct_builds SET state = 'failed', error_message = ?, updated_at = ? " +
        "WHERE project_id = ? AND state = 'running'",
    )
    .run("上次构建因服务重启已中断，请重新发送或重试", ts, store.projectId);
}

export const recoverDirectBuildsOnOpen = recoverInterruptedDirectBuilds;

export function isDirectBuildCandidate(store: WorkspaceStore, candidateId: string): boolean {
  if (!store.hasTable("direct_builds")) return false;
  const row = store.db
    .prepare("SELECT 1 AS found FROM direct_builds WHERE project_id = ? AND candidate_id = ? LIMIT 1")
    .get(store.projectId, candidateId) as { found?: number } | undefined;
  return Boolean(row?.found);
}

function collectWorkspaceTopLevelInputs(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const inputs: string[] = [];
  const seenLower = new Set<string>();
  for (const entry of entries) {
    const name = entry.name;
    const lower = name.toLowerCase();
    if (FORBIDDEN_TOP_LEVEL.has(lower)) continue;
    if (seenLower.has(lower)) continue;
    if (!name || name === "." || name === "..") continue;
    if (/[\x00-\x1f\x7f<>:"|?*]/.test(name) || name.endsWith(".") || name.endsWith(" ")) continue;
    if (WINDOWS_RESERVED.test(name)) continue;
    const full = join(rootDir, name);
    try {
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (!st.isFile() && !st.isDirectory()) continue;
    } catch {
      continue;
    }
    seenLower.add(lower);
    inputs.push(name);
  }
  return inputs;
}

function buildDirectBuildPrompt(store: WorkspaceStore, conversationId: string, triggerMessage: Message): string {
  const allMessages = store.listMessages(undefined, conversationId);
  const recent = allMessages
    .filter((m) => m.id !== triggerMessage.id)
    .slice(-12);

  const historyLines = recent.map((m) => {
    const speaker = m.author.trim().toLowerCase() === "user" ? "用户" : m.author;
    const body = m.body.trim().replace(/\r\n/g, "\n");
    const clipped = body.length > 1200 ? `${body.slice(0, 1200)}…` : body;
    return `${speaker}: ${clipped}`;
  });

  const historySection =
    historyLines.length > 0
      ? `最近对话上下文：\n${historyLines.join("\n\n")}\n\n`
      : "";

  const prompt =
    `[Direct Build 模式]\n` +
    `${historySection}` +
    `用户最新指令：\n${triggerMessage.body.trim()}\n\n` +
    `请在当前工作目录中直接编辑、创建或删除所需文件以完成上述需求。完成后，请用简洁清晰的中文总结你修改了哪些文件以及改动要点。`;

  return truncateUtf8Safe(prompt, MAX_AGENT_PROMPT_UTF8_BYTES);
}

function countDiffLineStats(diffText: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  if (!diffText) return { additions, deletions };
  const lines = diffText.split("\n");
  for (const line of lines) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

async function computeDirectBuildFileStats(
  store: WorkspaceStore,
  candidateId: string,
): Promise<{ changedFilesCount: number; files: DirectBuildFileStat[] }> {
  try {
    const preview = await buildCandidateDiffPreview(store, candidateId, {
      includeUnscopedCandidateFiles: true,
      maxTotalBytes: 256 * 1024,
      maxFileBytes: 64 * 1024,
      maxFileLines: 1000,
    });
    const files: DirectBuildFileStat[] = preview.files.map((f) => {
      const { additions, deletions } = countDiffLineStats(f.diff);
      return {
        path: f.path,
        status: f.status,
        additions,
        deletions,
      };
    });
    return {
      changedFilesCount: files.length,
      files,
    };
  } catch {
    return { changedFilesCount: 0, files: [] };
  }
}

function rowToBaseRecord(row: Record<string, unknown>, roleNames: Map<string, string>): Omit<DirectBuildRecord, "changedFilesCount" | "files"> {
  const roleId = String(row.role_id);
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    conversationId: String(row.conversation_id),
    messageId: String(row.message_id),
    roleId,
    roleName: roleNames.get(roleId) ?? roleId,
    candidateId: String(row.candidate_id),
    taskId: String(row.task_id),
    roundId: String(row.round_id),
    jobId: row.job_id == null ? null : String(row.job_id),
    state: String(row.state) as DirectBuildState,
    summaryMessageId: row.summary_message_id == null ? null : String(row.summary_message_id),
    errorMessage: row.error_message == null ? null : String(row.error_message),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function listDirectBuilds(
  store: WorkspaceStore,
  conversationId?: string,
): Promise<DirectBuildRecord[]> {
  if (!store.hasTable("direct_builds")) return [];
  const rows = (
    conversationId
      ? store.db
          .prepare(
            "SELECT * FROM direct_builds WHERE project_id = ? AND conversation_id = ? ORDER BY created_at ASC, id ASC",
          )
          .all(store.projectId, conversationId)
      : store.db
          .prepare("SELECT * FROM direct_builds WHERE project_id = ? ORDER BY created_at ASC, id ASC")
          .all(store.projectId)
  ) as Array<Record<string, unknown>>;

  const roleNames = new Map(store.listRoles().map((r) => [r.id, r.name]));
  const result: DirectBuildRecord[] = [];
  for (const row of rows) {
    const base = rowToBaseRecord(row, roleNames);
    if (base.state === "ready" || base.state === "applied") {
      const stats = await computeDirectBuildFileStats(store, base.candidateId);
      result.push({ ...base, ...stats });
    } else {
      result.push({ ...base, changedFilesCount: 0, files: [] });
    }
  }
  return result;
}

export async function getDirectBuild(
  store: WorkspaceStore,
  buildId: string,
): Promise<DirectBuildRecord | null> {
  if (!store.hasTable("direct_builds")) return null;
  const row = store.db
    .prepare("SELECT * FROM direct_builds WHERE id = ? AND project_id = ?")
    .get(buildId, store.projectId) as Record<string, unknown> | undefined;
  if (!row) return null;
  const roleNames = new Map(store.listRoles().map((r) => [r.id, r.name]));
  const base = rowToBaseRecord(row, roleNames);
  if (base.state === "ready" || base.state === "applied") {
    const stats = await computeDirectBuildFileStats(store, base.candidateId);
    return { ...base, ...stats };
  }
  return { ...base, changedFilesCount: 0, files: [] };
}

async function resolveDirectBuildApprovals(
  store: WorkspaceStore,
  providerStore: ProviderStore,
  codexBackend: CodexBackend | null | undefined,
  jobId: string,
  candidateSourcePath: string,
): Promise<void> {
  if (!codexBackend || !store.db.isOpen) return;
  try {
    const pending = providerStore.listApprovals("pending").filter((a) => a.jobId === jobId);
    for (const approval of pending) {
      let decision: "accept" | "decline" = "decline";
      if (approval.kind === "file") {
        const grantRootOk =
          typeof approval.payload.grantRoot !== "string" ||
          pathEqualsCaseAware(approval.payload.grantRoot, candidateSourcePath);
        if (grantRootOk) {
          const extracted = extractStructuredFileChangeItems(approval.payload, candidateSourcePath);
          if (extracted.ok) {
            let allSafe = true;
            for (const item of extracted.items) {
              const absTarget = resolve(candidateSourcePath, item.path);
              try {
                assertContained(candidateSourcePath, absTarget);
              } catch {
                allSafe = false;
                break;
              }
              const segments = item.path.split("/");
              let cur = resolve(candidateSourcePath);
              for (let i = 0; i < segments.length; i += 1) {
                cur = join(cur, segments[i]);
                try {
                  const st = fs.lstatSync(cur);
                  if (st.isSymbolicLink()) {
                    allSafe = false;
                    break;
                  }
                  if (i < segments.length - 1 && !st.isDirectory()) {
                    allSafe = false;
                    break;
                  }
                  if (i === segments.length - 1 && st.isDirectory()) {
                    allSafe = false;
                    break;
                  }
                } catch {
                  break;
                }
              }
              if (!allSafe) break;
            }
            if (allSafe) {
              decision = "accept";
            }
          }
        }
      }
      const { approval: decided, replay } = providerStore.recordApprovalDecision(approval.id, {
        requestId: `auto-direct-build-apr-${approval.id}`,
        threadId: approval.threadId,
        turnId: approval.turnId,
        attempt: approval.attempt,
        decision,
      });
      if (!replay) {
        await codexBackend.submitApprovalDecision(decided).catch(() => undefined);
      }
    }
  } catch {
    /* ignore transient approval races */
  }
}

async function driveDirectBuildJob(params: {
  store: WorkspaceStore;
  queue: RunQueue;
  codexBackend?: CodexBackend | null;
  buildId: string;
  jobId: string;
  conversationId: string;
  role: Role;
  candidateSourcePath: string;
  onStateChanged?: (reason: string) => void;
}): Promise<void> {
  const { store, queue, codexBackend, buildId, jobId, conversationId, role, candidateSourcePath, onStateChanged } =
    params;
  const providerStore = new ProviderStore(store);
  try {
    if (!store.db.isOpen) return;
    await queue.startNext(jobId).catch(() => undefined);
    let job = queue.get(jobId);
    while (store.db.isOpen && ["queued", "starting", "running"].includes(job.state)) {
      await resolveDirectBuildApprovals(store, providerStore, codexBackend, jobId, candidateSourcePath);
      await sleep(50);
      if (!store.db.isOpen) return;
      job = queue.get(jobId);
    }
    if (!store.db.isOpen) return;

    const currentRow = store.db
      .prepare("SELECT state FROM direct_builds WHERE id = ? AND project_id = ?")
      .get(buildId, store.projectId) as { state?: string } | undefined;
    if (!currentRow || currentRow.state !== "running") {
      return;
    }

    const attempt = job.attempt > 0 ? providerStore.getAttempt(job.id, job.attempt) : null;
    if (job.state === "succeeded") {
      let summaryMessageId = attempt?.resultMessageId ?? null;
      const ts = nowIso();
      if (summaryMessageId) {
        store.db
          .prepare("UPDATE messages SET conversation_id = ? WHERE id = ?")
          .run(conversationId, summaryMessageId);
        if (store.hasTable("conversations")) {
          store.db
            .prepare("UPDATE conversations SET updated_at = ? WHERE id = ? AND project_id = ?")
            .run(ts, conversationId, store.projectId);
        }
      } else {
        const posted = store.sendMessage({
          roleId: role.id,
          conversationId,
          author: role.name,
          body: "已完成代码修改，请查看下方改动预览。",
          requestId: `direct-build-summary:${buildId}`,
        });
        summaryMessageId = posted.id;
      }
      store.db
        .prepare(
          "UPDATE direct_builds SET state = 'ready', summary_message_id = ?, updated_at = ? " +
            "WHERE id = ? AND project_id = ? AND state = 'running'",
        )
        .run(summaryMessageId, ts, buildId, store.projectId);
      onStateChanged?.("direct_build_ready");
    } else {
      let errorMessage =
        attempt?.unknownReason ||
        `构建执行失败（状态：${job.state}）`;
      if (job.runId) {
        const runRow = store.db
          .prepare("SELECT end_reason FROM runs WHERE id = ?")
          .get(job.runId) as { end_reason?: string | null } | undefined;
        if (runRow?.end_reason) {
          errorMessage = runRow.end_reason;
        }
      }
      store.db
        .prepare(
          "UPDATE direct_builds SET state = 'failed', error_message = ?, updated_at = ? " +
            "WHERE id = ? AND project_id = ? AND state = 'running'",
        )
        .run(errorMessage, nowIso(), buildId, store.projectId);
      onStateChanged?.("direct_build_failed");
    }
  } catch (err) {
    if (!store.db.isOpen) return;
    const msg = err instanceof Error ? err.message : String(err);
    try {
      store.db
        .prepare(
          "UPDATE direct_builds SET state = 'failed', error_message = ?, updated_at = ? " +
            "WHERE id = ? AND project_id = ? AND state = 'running'",
        )
        .run(msg, nowIso(), buildId, store.projectId);
      onStateChanged?.("direct_build_failed");
    } catch {
      /* ignore db closed errors */
    }
  }
}

export async function startDirectBuild(input: StartDirectBuildInput): Promise<DirectBuildRecord> {
  const { store, queue, codexBackend, capabilities, message, role, onStateChanged } = input;
  store.assertWritable("startDirectBuild");

  const conversationId = message.conversationId || DEFAULT_CONVERSATION_ID;
  const buildId = randomUUID();
  const shortTitle = message.body.trim().replace(/\s+/g, " ").slice(0, 60) || "Direct Build";
  const task = draftTask(store, `Direct Build: ${shortTitle}`, `direct-build-task:${buildId}`);
  const round = draftRound(store, task.id, "Direct Build Round", `direct-build-round:${buildId}`);
  const topLevelInputs = collectWorkspaceTopLevelInputs(store.root);
  const candidate = await createSnapshotCandidate(store, {
    projectId: store.projectId,
    taskId: task.id,
    roundId: round.id,
    operationId: `direct-build-cand:${buildId}`,
    inputs: topLevelInputs,
    exclusions: [],
  });

  const ts = nowIso();
  store.db
    .prepare(
      "INSERT INTO direct_builds (" +
        "id, project_id, conversation_id, message_id, role_id, candidate_id, task_id, round_id, " +
        "job_id, state, summary_message_id, error_message, created_at, updated_at" +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'running', NULL, NULL, ?, ?)",
    )
    .run(
      buildId,
      store.projectId,
      conversationId,
      message.id,
      role.id,
      candidate.candidateId,
      task.id,
      round.id,
      ts,
      ts,
    );

  const normalizedCfg = validateRoleBackendConfig(role, capabilities);
  const backendId = normalizedCfg.backend;
  const backendVersion = backendVersionFor(backendId);
  const memberConfigFingerprint = computeMemberConfigFingerprint(normalizedCfg);
  const prompt = buildDirectBuildPrompt(store, conversationId, message);

  const providerStore = new ProviderStore(store);
  try {
    const { request: agentReq } = await providerStore.createAgentRequest({
      requestId: `direct-build-req:${buildId}`,
      taskId: task.id,
      roundId: round.id,
      roleId: role.id,
      candidateId: candidate.candidateId,
      sessionId: null,
      conversationId,
      prompt,
      backend: backendId,
      provider: normalizedCfg.provider,
      model: normalizedCfg.model ?? "default",
      effort: normalizedCfg.effort,
      memberConfigVersion: normalizedCfg.configVersion,
      memberConfigFingerprint,
      purpose: "execute",
      visibility: [role.id],
    });

    const { job } = queue.submitResult({
      requestId: `direct-build-job:${buildId}`,
      taskId: task.id,
      roundId: round.id,
      backend: backendId,
      backendVersion,
      agentRequestId: agentReq.id,
    });

    store.db
      .prepare("UPDATE direct_builds SET job_id = ?, updated_at = ? WHERE id = ? AND project_id = ?")
      .run(job.id, nowIso(), buildId, store.projectId);

    const driverPromise = driveDirectBuildJob({
      store,
      queue,
      codexBackend,
      buildId,
      jobId: job.id,
      conversationId,
      role,
      candidateSourcePath: candidate.sourcePath,
      onStateChanged,
    }).finally(() => {
      if (activeDrivers.get(buildId) === driverPromise) {
        activeDrivers.delete(buildId);
      }
    });
    activeDrivers.set(buildId, driverPromise);

    onStateChanged?.("direct_build_started");

    return {
      id: buildId,
      projectId: store.projectId,
      conversationId,
      messageId: message.id,
      roleId: role.id,
      roleName: role.name,
      candidateId: candidate.candidateId,
      taskId: task.id,
      roundId: round.id,
      jobId: job.id,
      state: "running",
      summaryMessageId: null,
      errorMessage: null,
      changedFilesCount: 0,
      files: [],
      createdAt: ts,
      updatedAt: ts,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    store.db
      .prepare(
        "UPDATE direct_builds SET state = 'failed', error_message = ?, updated_at = ? WHERE id = ? AND project_id = ?",
      )
      .run(errMsg, nowIso(), buildId, store.projectId);
    onStateChanged?.("direct_build_failed");
    throw err;
  }
}

function validateSafeDirectBuildPath(relPath: string): string[] {
  if (
    !relPath ||
    relPath.includes("\\") ||
    relPath.includes("\u0000") ||
    relPath.startsWith("/") ||
    /^[a-zA-Z]:/.test(relPath)
  ) {
    throw new WorkspaceError("PATH_UNSAFE", `unsafe relative path: ${relPath}`);
  }
  const segments = relPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new WorkspaceError("PATH_UNSAFE", `unsafe path segment: ${relPath}`);
    }
    if (FORBIDDEN_TOP_LEVEL.has(seg.toLowerCase())) {
      throw new WorkspaceError("PATH_UNSAFE", `restricted path segment: ${relPath}`);
    }
    if (WINDOWS_RESERVED.test(seg)) {
      throw new WorkspaceError("PATH_UNSAFE", `reserved Windows filename: ${relPath}`);
    }
  }
  return segments;
}

function assertNoSymlinkAncestors(rootDir: string, segments: string[]): void {
  let cur = resolve(rootDir);
  for (let i = 0; i < segments.length; i += 1) {
    cur = join(cur, segments[i]);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new WorkspaceError("PATH_UNSAFE", `symbolic link or junction is not allowed: ${segments.slice(0, i + 1).join("/")}`);
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw new WorkspaceError("PATH_UNSAFE", `non-directory ancestor: ${segments.slice(0, i + 1).join("/")}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        break;
      }
      throw err;
    }
  }
}

export async function applyDirectBuild(
  store: WorkspaceStore,
  buildId: string,
): Promise<DirectBuildRecord> {
  store.assertWritable("applyDirectBuild");
  if (!store.hasTable("direct_builds")) {
    throw new WorkspaceError("NOT_FOUND", `direct build not found: ${buildId}`);
  }
  const row = store.db
    .prepare("SELECT * FROM direct_builds WHERE id = ? AND project_id = ?")
    .get(buildId, store.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new WorkspaceError("NOT_FOUND", `direct build not found: ${buildId}`);
  }
  const state = String(row.state) as DirectBuildState;
  if (state !== "ready") {
    throw new CollaborationError("conflict", `direct build in state '${state}' cannot be applied`);
  }

  const candidateId = String(row.candidate_id);
  const candidate = await getCandidate(store, candidateId);
  if (candidate.materialsCleaned || !fs.existsSync(candidate.sourcePath) || !fs.existsSync(candidate.baselinePath)) {
    throw new CollaborationError("conflict", "candidate workspace materials are unavailable or cleaned");
  }

  const baseline = JSON.parse(fs.readFileSync(candidate.baselinePath, "utf8")) as CandidateBaseline;
  const baselineMap = new Map(baseline.entries.map((entry) => [entry.path, entry]));
  const scanned = scanCandidateDirectoryFiles(candidate.sourcePath);
  if (scanned.unsafePaths.length > 0) {
    throw new WorkspaceError("PATH_UNSAFE", `unsafe candidate paths detected: ${scanned.unsafePaths.join(", ")}`);
  }

  const allPaths = Array.from(new Set([...baselineMap.keys(), ...scanned.files.keys()])).sort();
  const changes: Array<{ path: string; operation: "add" | "modify" | "delete" }> = [];
  for (const relPath of allPaths) {
    const base = baselineMap.get(relPath);
    const cur = scanned.files.get(relPath);
    if (base && !cur) {
      changes.push({ path: relPath, operation: "delete" });
    } else if (!base && cur) {
      changes.push({ path: relPath, operation: "add" });
    } else if (base && cur && (base.sha256 !== cur.sha256 || base.bytes !== cur.bytes)) {
      changes.push({ path: relPath, operation: "modify" });
    }
  }

  // Pre-validate all paths before writing any file
  for (const change of changes) {
    const segments = validateSafeDirectBuildPath(change.path);
    const targetAbs = resolve(store.root, ...segments);
    assertContained(store.root, targetAbs);
    assertNoSymlinkAncestors(store.root, segments);
    if (change.operation !== "delete") {
      const sourceAbs = resolve(candidate.sourcePath, ...segments);
      assertContained(candidate.sourcePath, sourceAbs);
      assertNoSymlinkAncestors(candidate.sourcePath, segments);
    }
  }

  for (const change of changes) {
    const segments = change.path.split("/");
    const targetAbs = resolve(store.root, ...segments);
    if (change.operation === "delete") {
      try {
        const st = fs.lstatSync(targetAbs);
        if (st.isFile() && !st.isSymbolicLink()) {
          fs.unlinkSync(targetAbs);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }
    } else {
      const sourceAbs = resolve(candidate.sourcePath, ...segments);
      const content = fs.readFileSync(sourceAbs);
      fs.mkdirSync(dirname(targetAbs), { recursive: true });
      const tmpPath = `${targetAbs}.pa-apply-${randomUUID()}`;
      fs.writeFileSync(tmpPath, content);
      fs.renameSync(tmpPath, targetAbs);
    }
  }

  const ts = nowIso();
  store.db
    .prepare("UPDATE direct_builds SET state = 'applied', updated_at = ? WHERE id = ? AND project_id = ?")
    .run(ts, buildId, store.projectId);

  const updated = await getDirectBuild(store, buildId);
  if (!updated) {
    throw new WorkspaceError("NOT_FOUND", `direct build not found after apply: ${buildId}`);
  }
  return updated;
}

export async function discardDirectBuild(
  store: WorkspaceStore,
  buildId: string,
): Promise<DirectBuildRecord> {
  store.assertWritable("discardDirectBuild");
  if (!store.hasTable("direct_builds")) {
    throw new WorkspaceError("NOT_FOUND", `direct build not found: ${buildId}`);
  }
  const row = store.db
    .prepare("SELECT * FROM direct_builds WHERE id = ? AND project_id = ?")
    .get(buildId, store.projectId) as Record<string, unknown> | undefined;
  if (!row) {
    throw new WorkspaceError("NOT_FOUND", `direct build not found: ${buildId}`);
  }
  const state = String(row.state) as DirectBuildState;
  if (state !== "ready" && state !== "failed") {
    throw new CollaborationError("conflict", `direct build in state '${state}' cannot be discarded`);
  }

  const ts = nowIso();
  store.db
    .prepare("UPDATE direct_builds SET state = 'discarded', updated_at = ? WHERE id = ? AND project_id = ?")
    .run(ts, buildId, store.projectId);

  const updated = await getDirectBuild(store, buildId);
  if (!updated) {
    throw new WorkspaceError("NOT_FOUND", `direct build not found after discard: ${buildId}`);
  }
  return updated;
}

export async function waitForActiveDirectBuilds(): Promise<void> {
  if (activeDrivers.size === 0) return;
  await Promise.allSettled([...activeDrivers.values()]);
}
