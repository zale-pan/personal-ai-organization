import type { WorkSummary } from "../../../../../packages/graph/work-summary.ts";
import type { State } from "../../types.ts";

export type DeferUntil = "hour" | "tomorrow";
const hour = 60 * 60 * 1000;

// A failed round or partial write may still have a review link. Only known
// successful stages enter the two ordinary queues. Surface new states first.
export function inboxCategory(item: WorkSummary): "issues" | "review" | "advance" {
  switch (item.label) {
    case "待提交验收":
    case "待验收":
    case "待采纳": return "review";
    case "待批准":
    case "待实施": return "advance";
    default: return "issues";
  }
}

export function wakeAt(when: DeferUntil, now: number) {
  if (when === "hour") return now + hour;
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return tomorrow.setHours(9, 0, 0, 0);
}

export function parseUntil(raw: string, now: number) {
  if (!/^[1-9]\d{0,15}$/.test(raw)) return;
  const time = Number(raw);
  // Tomorrow at 09:00 can be more than 33 hours away across a clock change.
  if (Number.isSafeInteger(time) && time > now && time <= now + 36 * hour) return time;
}

// Synchronous FNV-1a fingerprint for local preference keys. Keep workspace
// paths and all display text out of storage, including its key names.
function fingerprint(parts: unknown[]) {
  const input = JSON.stringify(parts);
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(input.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

export function inboxScope(state: State, enabled: boolean) {
  const binding = state.workspaceBinding;
  if (!enabled || !state.bound || state.workspaceMode !== "read-write" || binding?.workspaceMode !== "read-write" ||
      !binding.root || !binding.projectId || binding.projectId !== state.workspace?.projectId ||
      !Array.isArray(state.workSummary)) return;
  // Instance and epoch change on restart. This is a per-project preference.
  return "atelier:inbox:v1:" + fingerprint([binding.root, binding.projectId, "owner"]) + ":";
}

// Each work item version owns a single localStorage entry. Independent windows
// can update different items without overwriting each other's lists.
export function inboxKeys(state: State, scope: string | undefined) {
  const keys = new Map<WorkSummary, string>();
  if (!scope) return keys;
  const plans = new Map<string, NonNullable<State["collaboration"]>["plans"][number]>();
  for (const plan of state.collaboration?.plans ?? []) {
    if ((plans.get(plan.planId)?.version ?? -1) < plan.version) plans.set(plan.planId, plan);
  }
  const rounds = new Map((state.developmentRounds ?? state.collaboration?.developmentRounds ?? []).map(r => [r.id, r]));
  const discussions = new Map(state.collaboration?.discussions?.map(d => [d.id, d]));
  for (const item of state.workSummary ?? []) {
    if (item.group !== "attention" || item.supersededByPlanId || !item.id || !item.taskId) continue;
    const plan = item.kind === "plan" ? plans.get(item.id) : undefined;
    const round = item.kind === "round" ? rounds.get(item.id) : undefined;
    const discussion = item.kind === "discussion" ? discussions.get(item.id) : undefined;
    // Direct builds are loaded per conversation. Only use project-wide fields
    // so navigating to a different conversation cannot wake an unchanged item.
    const planVersion = /^方案 v(\d+)$/.exec(item.detail)?.[1];
    keys.set(item, scope + fingerprint([item.kind, item.id, item.taskId, item.roundId, item.jobId,
      item.label, !!item.review, item.updatedAt, planVersion, plan?.version, plan?.revision,
      round?.version, round?.planVersion, round?.revision, discussion?.revision]));
  }
  return keys;
}
