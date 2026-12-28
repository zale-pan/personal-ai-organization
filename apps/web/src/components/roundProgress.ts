import type { DevelopmentRoundSummary } from "./DevelopmentRound.tsx";
import { reviewDecision } from "./reviewMessage.ts";
import { checkScriptPath } from "../features/workbench/projectFiles.ts";

type Member = { id: string; name: string };
type Reply = {
  id: string; author: string; roleId: string | null; body: string; source?: { sessionId?: string } | null;
};

// Retries modify the same candidate. Only the latest round can act on its files.
// A missing or ambiguous link must never allow closing a shared candidate.
export function retryChildren(rounds: readonly DevelopmentRoundSummary[]) {
  const children = new Map<string, DevelopmentRoundSummary | null>();
  const byId = new Map(rounds.map(r => [r.id, r]));
  for (const child of rounds) {
    if (!child.parentRoundId) continue;
    const parent = byId.get(child.parentRoundId);
    const valid = parent && parent.id !== child.id && parent.projectId === child.projectId &&
      parent.candidateId === child.candidateId && parent.planId === child.planId &&
      parent.planVersion === child.planVersion && !children.has(parent.id);
    children.set(child.parentRoundId, valid ? child : null);
  }
  return children;
}

export function canArchiveRetry(parentId: string, children: ReturnType<typeof retryChildren>) {
  let last = children.get(parentId);
  const seen = new Set([parentId]);
  while (last && children.has(last.id)) {
    if (seen.has(last.id) || last.writePermission || last.state !== "failed") return false;
    seen.add(last.id);
    last = children.get(last.id);
  }
  return !!last && !last.writePermission && (last.state === "applied" || last.closure?.status === "complete");
}

export function verificationAttempts(rounds: readonly DevelopmentRoundSummary[]) {
  const children = retryChildren(rounds);
  const attempts = new Map<string, number>();
  for (const root of rounds) {
    if (root.parentRoundId || !children.get(root.id)) continue;
    let attempt = 0;
    let current: DevelopmentRoundSummary | null | undefined = root;
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      if (current.reviewJobId) {
        attempt++;
        const id = current.reviewResultMessageId;
        if (id && id !== current.manifest?.reviewResultMessageId) attempts.set(id, attempt);
      }
      current = children.get(current.id);
    }
  }
  return attempts;
}

export function isVerificationReply(round: DevelopmentRoundSummary, reply: Reply) {
  return !!round.reviewResultMessageId && round.reviewResultMessageId === reply.id &&
    round.manifest?.reviewResultMessageId !== reply.id && !!round.reviewSessionId && !!round.manifest?.reviewRoleId &&
    !/^(owner|user|system)$/i.test(reply.author) && reply.roleId === round.manifest.reviewRoleId &&
    reply.source?.sessionId === round.reviewSessionId;
}

// Use the roles frozen for this round. The current project's assignments may have changed.
export function activeRoundLabel(round: DevelopmentRoundSummary, roles: Member[]) {
  const name = (id?: string) => roles.find(role => role.id === id)?.name;
  if (round.state === "running" || (round.state === "dispatched" && round.jobState === "running")) {
    return (name(round.manifest?.implementationRoleId) ?? "实施人") + "正在按方案修改副本";
  }
  if (round.state === "verifying") {
    return round.reviewJobId ? (name(round.manifest?.reviewRoleId) ?? "审核人") + "正在独立验收" : "正在核对实施结果";
  }
}

export function roundRejection(round: DevelopmentRoundSummary, messages: readonly Reply[]) {
  if (round.state !== "failed" || !round.reviewJobId || round.checks?.some(c => c.exitCode !== 0) ||
      reviewDecision(round.failureReason) !== "rejected") return;
  const id = round.reviewResultMessageId;
  // This id is bound to the final successful review attempt by the server. The
  // similarly named id in the manifest belongs to the earlier *plan* review.
  if (!id || id === round.manifest?.reviewResultMessageId || !round.reviewSessionId || !round.manifest?.reviewRoleId) {
    return {};
  }
  const reply = messages.find(m => m.id === id);
  if (!reply) return { id };
  if (!isVerificationReply(round, reply)) return {};
  const reason = /^REVIEW REJECTED\s*[:：]\s*([\s\S]+)$/i.exec(reply.body.trim())?.[1].trim();
  return { id, reason };
}

export function checkSummary(checks: DevelopmentRoundSummary["checks"]) {
  return "自动检查 " + checks.filter(c => c.exitCode === 0).length + "/" + checks.length + " 通过";
}

// MODULE_NOT_FOUND also covers missing imports. Only identify an absent
// entry script when Node reports that exact file with no importing module.
export function missingEntryScript(checks: readonly Pick<DevelopmentRoundSummary["checks"][number],
  "argv" | "cwd" | "resolvedCwd" | "stderr" | "exitCode">[]) {
  for (const { argv, cwd, resolvedCwd, stderr, exitCode } of checks) {
    if (exitCode !== 1 || !resolvedCwd || !stderr || !/^node(?:\.exe)?$/i.test(argv?.[0]) ||
        !/^\s*code: 'MODULE_NOT_FOUND',\s*requireStack: \[\]\s*$/m.test(stderr)) continue;
    const script = checkScriptPath(argv, cwd);
    const argument = checkScriptPath(argv);
    const missing = /^Error: Cannot find module '([^\r\n]+)'$/m.exec(stderr)?.[1];
    if (!script || !argument || !missing) continue;
    const base = resolvedCwd.replaceAll("\\", "/").replace(/\/$/, "");
    const expected = base + "/" + argument;
    const actual = missing.replaceAll("\\", "/");
    if (/^[a-z]:\//i.test(base) ? expected.toLowerCase() === actual.toLowerCase()
      : base.startsWith("/") && expected === actual) return script;
  }
}
