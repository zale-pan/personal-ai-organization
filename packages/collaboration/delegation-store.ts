import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { CollaborationError, sha256Hex } from "./contracts.ts";
import type { Delegation, DelegationRequest } from "../contracts/delegation.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import type { CandidateRecord } from "../workspace/candidates.ts";
import { getApplyHistory } from "../workspace/apply-history.ts";

const prefix = "__pa_internal__:delegation:v1:";
export const delegatedRole = "AI 托管";

export interface DelegationRecord {
  item: Delegation;
  pid: number;
  revocations: boolean;
  taskId: string;
  roundId: string;
  triggerId: string;
  original: Record<string, string | null>;
  last: Record<string, string | null>;
  baselineHash?: string;
  digest?: string;
  receipts: Record<string, string>;
}

export function activeStatus(item: Delegation) {
  return ["planning", "implementing", "reviewing"].includes(item.status);
}

export function audit(record: DelegationRecord, actor: Delegation["audit"][number]["actor"], text: string) {
  record.item.summary = text;
  record.item.audit.push({ at: new Date().toISOString(), actor, text });
}

function parse(row: Record<string, unknown>): DelegationRecord {
  if (typeof row.result !== "string" || sha256Hex(row.result) !== row.fingerprint) {
    throw new CollaborationError("conflict", "托管记录校验失败");
  }
  const record: DelegationRecord = JSON.parse(row.result);
  if (prefix + record.item.id !== row.key) throw new CollaborationError("conflict", "托管记录不匹配");
  return record;
}

export function readDelegations(store: WorkspaceStore): DelegationRecord[] {
  return store.db.prepare("SELECT key, result, fingerprint FROM requests WHERE key GLOB ? ORDER BY rowid DESC")
    .all(prefix + "*").map(parse);
}

// A normal direct build may add any safe file. An assistant grant only covers
// explicit paths, including newly created ones. Do not read an injected file
// for a diff even when it is inside a normally ignored folder.
export function checkDelegatedScope(store: WorkspaceStore, candidate: CandidateRecord) {
  if (!candidate.operationId.startsWith("delegation-") || candidate.materialsCleaned) return;
  const id = candidate.operationId.slice("delegation-".length);
  const row = store.db.prepare("SELECT key, result, fingerprint FROM requests WHERE key=?").get(prefix + id);
  if (!row) return;
  const record = parse(row);
  const paths = record.item.paths;
  const invalid = () => { throw new CollaborationError("conflict", "托管副本超出授权范围，已停止读取"); };
  if (candidate.projectId !== store.projectId || candidate.roundId !== record.roundId ||
      candidate.taskId !== record.taskId || candidate.candidateId !== record.item.candidateId ||
      candidate.inputs.some(path => !paths.includes(path))) invalid();
  function walk(dir: string, parent: string) {
    if (realpathSync.native(dir) !== dir) invalid();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = parent + entry.name;
      if (entry.isSymbolicLink()) invalid();
      if (entry.isDirectory() && paths.some(p => p.startsWith(path + "/"))) {
        walk(join(dir, entry.name), path + "/");
      } else {
        if (!entry.isFile() || !paths.includes(path)) invalid();
        const file = join(dir, entry.name);
        const st = lstatSync(file);
        if (!st.isFile() || st.nlink !== 1 || st.size > 32 * 1024 || realpathSync.native(file) !== file ||
            sha256Hex(readFileSync(file)) !== record.last[path]) invalid();
      }
    }
  }
  walk(candidate.sourcePath, "");
}

// A managed build must still be exactly the reviewed candidate if the owner
// later chooses to adopt it via the normal review page.
export function assertDelegationDigest(store: WorkspaceStore, buildId: string, candidateId: string, digest: string) {
  const row = store.db.prepare("SELECT key, result, fingerprint FROM requests WHERE key=?").get(prefix + buildId);
  const record = row && parse(row);
  if (!record || record.item.directBuildId !== buildId || record.item.candidateId !== candidateId ||
      record.digest !== digest || record.item.status !== "ready") {
    throw new CollaborationError("conflict", "托管候选已变更，请重新确认任务");
  }
}

export function saveRecord(store: WorkspaceStore, record: DelegationRecord) {
  store.assertWritable("delegation");
  const item = record.item;
  const previous = item.revision;
  const updatedAt = new Date().toISOString();
  const raw = JSON.stringify({ ...record, item: { ...item, revision: previous + 1, updatedAt } });
  const key = prefix + item.id;
  if (!previous) {
    store.db.prepare("INSERT INTO requests(key, fingerprint, result) VALUES(?,?,?)").run(key, sha256Hex(raw), raw);
  } else {
    const write = store.db.prepare(
      "UPDATE requests SET fingerprint=?, result=? WHERE key=? AND json_extract(result, '$.item.revision')=?",
    ).run(sha256Hex(raw), raw, key, previous);
    if (!write.changes) throw new CollaborationError("stale_revision", "托管进度已变化，请刷新");
  }
  item.revision++;
  item.updatedAt = updatedAt;
}

export function commit<T>(store: WorkspaceStore, action: () => T): T {
  store.db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    store.db.exec("COMMIT");
    return result;
  } catch (error) {
    store.db.exec("ROLLBACK");
    throw error;
  }
}

export function relatedMessage(store: WorkspaceStore, record: DelegationRecord, text: string) {
  return store.sendMessage({
    author: "system", conversationId: record.item.conversationId,
    audience: ["delegation-owner-" + record.item.id], body: text,
  });
}

export function publishReview(store: WorkspaceStore, record: DelegationRecord, digest: string) {
  const item = record.item;
  item.directBuildId = item.id;
  record.digest = digest;
  item.status = "ready";
  commit(store, () => {
    const summary = relatedMessage(store, record, "AI 托管 · " + item.summary);
    const now = new Date().toISOString();
    store.db.prepare(
      "INSERT INTO direct_builds(id,project_id,conversation_id,message_id,role_id,candidate_id,task_id,round_id," +
      "state,summary_message_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'ready',?,?,?)",
    ).run(item.id, store.projectId, item.conversationId, record.triggerId, delegatedRole, item.candidateId,
      record.taskId, record.roundId, summary.id, now, now);
    saveRecord(store, record);
  });
}

export function projectDelegation(store: WorkspaceStore, record: DelegationRecord): Delegation {
  const item = { ...record.item };
  if (item.directBuildId) {
    const row = store.db.prepare("SELECT state FROM direct_builds WHERE id=? AND project_id=?")
      .get(item.directBuildId, store.projectId);
    if (getApplyHistory(store, "direct", item.directBuildId)?.status === "reverted") {
      item.status = "reverted";
      item.summary = "已撤销这次改动。";
    } else if (row?.state === "applied") {
      item.status = "applied";
      if (record.item.status !== "applied") item.summary = "已采纳，改动已写入本地。";
    } else if (row?.state === "discarded") {
      item.status = "discarded";
      item.summary = "已放弃这次改动。";
    }
  }
  return item;
}

export function reserveDelegation(store: WorkspaceStore, input: DelegationRequest, model: string,
    original: Record<string, string | null>, receipts: Record<string, string>): DelegationRecord {
  const now = new Date().toISOString();
  const item: Delegation = {
    ...input, id: randomUUID(), revision: 0, status: "planning", model, createdAt: now, updatedAt: now,
    steps: [], completedSteps: 0, candidateId: "", audit: [], summary: "",
    usage: { requests: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 },
  };
  const record: DelegationRecord = {
    item, original, last: original, taskId: "", roundId: "", triggerId: "",
    revocations: false, pid: process.pid, receipts,
  };
  return commit(store, () => {
    if (readDelegations(store).some(r => activeStatus(r.item) || r.item.status === "paused")) {
      throw new CollaborationError("busy", "已有任务在进行。请等待完成或先取消。");
    }
    record.triggerId = relatedMessage(store, record, "AI 托管 · " + item.goal).id;
    audit(record, "owner", `仅可修改 ${item.paths.length} 个文件，最多 ${item.maxSteps} 步。` +
      (item.autoApply ? "复核通过后自动写入本地。" : "复核后由你决定是否采纳。"));
    saveRecord(store, record);
    return record;
  });
}
