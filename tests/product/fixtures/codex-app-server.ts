import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const rawArgs = process.argv.slice(2);
const hasVersionFlag = rawArgs.includes("--version");
const posArgs = rawArgs.filter((arg) => arg !== "--version");
const scenario = process.env.PA_TEST_CODEX_SCENARIO || posArgs[0] || "ready";
const tracePath = process.env.PA_TEST_CODEX_TRACE || posArgs[1] || "";

function nextGlobalTurnNumber(): number {
  if (!tracePath) return turnCounter;
  const countPath = `${tracePath}.turncount`;
  let prev = 0;
  try {
    if (existsSync(countPath)) {
      prev = Number(readFileSync(countPath, "utf8").trim()) || 0;
    }
  } catch {
    prev = 0;
  }
  const next = prev + 1;
  mkdirSync(dirname(countPath), { recursive: true });
  writeFileSync(countPath, String(next), "utf8");
  return next;
}

function trace(entry: Record<string, unknown>): void {
  if (!tracePath) return;
  mkdirSync(dirname(tracePath), { recursive: true });
  appendFileSync(tracePath, `${JSON.stringify(entry)}\n`, "utf8");
}

if (hasVersionFlag) {
  if (scenario === "version-mismatch") {
    process.stdout.write("codex-cli 0.168.0\n");
  } else {
    process.stdout.write("codex-cli 0.169.0-alpha.11.1\n");
  }
  process.exit(0);
}

let initialized = false;
let accountReads = 0;
let currentThreadId = scenario.startsWith("thread-") ? scenario : `thr-${scenario}-1`;
let currentTurnId = "";
let turnCounter = 0;
let turnActive = false;
let pendingApprovalReqId: string | number | null = null;
let pendingApprovalKind: "command" | "file" | "permissions" | null = null;
let activeTimer: NodeJS.Timeout | null = null;
let lastThreadCwd = process.cwd();
let lastThreadModel = "gpt-5.3-codex";
let lastThreadPath: string | null = null;

function computeRolloutPath(threadId: string): string | null {
  const codexHome = process.env.CODEX_HOME?.trim();
  if (!codexHome) return null;
  if (scenario === "rollout-untrusted-path") {
    return join(process.cwd(), `untrusted-rollout-${threadId}.jsonl`);
  }
  return join(codexHome, "sessions", "2026", "11", "23", `rollout-${threadId}.jsonl`);
}

function writeRolloutForScenario(turnId: string): void {
  if (!scenario.startsWith("rollout-") || !lastThreadPath) return;
  if (scenario === "rollout-missing-file") return;
  mkdirSync(dirname(lastThreadPath), { recursive: true });
  const lines: Array<Record<string, unknown>> = [];
  if (scenario === "rollout-other-thread") {
    lines.push({
      type: "session_meta",
      payload: { id: "thr-foreign-999", cwd: lastThreadCwd },
    });
    lines.push({
      type: "turn_context",
      payload: { turn_id: turnId, cwd: lastThreadCwd, model: lastThreadModel, effort: "high" },
    });
  } else if (scenario === "rollout-old-turn-only") {
    lines.push({
      type: "session_meta",
      payload: { id: currentThreadId, cwd: lastThreadCwd },
    });
    lines.push({
      type: "turn_context",
      payload: { turn_id: "turn-old-000", cwd: lastThreadCwd, model: lastThreadModel, effort: "high" },
    });
  } else if (scenario === "rollout-conflict") {
    lines.push({
      type: "session_meta",
      payload: { id: currentThreadId, cwd: lastThreadCwd },
    });
    lines.push({
      type: "turn_context",
      payload: { turn_id: turnId, cwd: lastThreadCwd, model: lastThreadModel, effort: "low" },
    });
    lines.push({
      type: "turn_context",
      payload: { turn_id: turnId, cwd: lastThreadCwd, model: lastThreadModel, effort: "high" },
    });
  } else if (scenario === "rollout-no-effort-configured") {
    lines.push({
      type: "session_meta",
      payload: { id: currentThreadId, cwd: lastThreadCwd },
    });
    lines.push({
      type: "turn_context",
      payload: { turn_id: turnId, cwd: lastThreadCwd, model: lastThreadModel, effort: null },
    });
  } else if (scenario === "rollout-unspecified") {
    lines.push({
      type: "session_meta",
      payload: { id: currentThreadId, cwd: lastThreadCwd },
    });
    lines.push({
      type: "turn_context",
      payload: { turn_id: turnId, cwd: lastThreadCwd, model: lastThreadModel, effort: "unspecified" },
    });
  } else {
    // rollout-mismatch, rollout-via-thread-read, rollout-untrusted-path, rollout-null-requested-with-high
    const effectiveEffort = scenario === "rollout-via-thread-read" ? "medium" : "high";
    lines.push({
      type: "session_meta",
      payload: { id: currentThreadId, cwd: lastThreadCwd },
    });
    lines.push({
      type: "turn_context",
      payload: { turn_id: "turn-old-000", cwd: lastThreadCwd, model: lastThreadModel, effort: "low" },
    });
    lines.push({
      type: "turn_context",
      payload: { turn_id: turnId, cwd: lastThreadCwd, model: lastThreadModel, effort: effectiveEffort },
    });
  }
  writeFileSync(lastThreadPath, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
}

let splitWriteQueue: Promise<void> = Promise.resolve();

function send(frame: unknown): void {
  const line = `${JSON.stringify(frame)}\n`;
  if (scenario === "split-and-replay") {
    const mid = Math.max(1, Math.floor(line.length / 2));
    splitWriteQueue = splitWriteQueue.then(
      () =>
        new Promise<void>((resolveWrite) => {
          process.stdout.write(line.slice(0, mid));
          setTimeout(() => {
            process.stdout.write(line.slice(mid));
            resolveWrite();
          }, 5);
        }),
    );
    return;
  }
  process.stdout.write(line);
}

function sendResult(id: string | number, result: unknown): void {
  send({ id, result });
}

function sendError(id: string | number, code: number, message: string): void {
  send({ id, error: { code, message } });
}

let lineBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  lineBuf += chunk;
  while (true) {
    const nl = lineBuf.indexOf("\n");
    if (nl < 0) break;
    const raw = lineBuf.slice(0, nl).trim();
    lineBuf = lineBuf.slice(nl + 1);
    if (!raw) continue;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    handleIncoming(msg);
  }
});

function startCancellableTurn(): void {
  turnActive = true;
  trace({ event: "fixture_turn_started", threadId: currentThreadId, turnId: currentTurnId });
  send({
    method: "turn/started",
    params: { threadId: currentThreadId, turn: { id: currentTurnId, status: "inProgress", items: [] } },
  });
}

function completeTurn(status: "completed" | "failed" | "interrupted", assistantText?: string): void {
  if (activeTimer) {
    clearTimeout(activeTimer);
    activeTimer = null;
  }
  const review = assistantText === "REVIEW APPROVED";
  if (review && scenario === "review-stale-delta") {
    send({ method: "item/agentMessage/delta", params: { threadId: currentThreadId, turnId: currentTurnId,
      itemId: "unfinished", delta: "REVIEW APPROVED" } });
    assistantText = "REVIEW REJECTED: final decision";
  }
  if (assistantText !== undefined) {
    const itemId = `msg-${turnCounter}`;
    send({
      method: "item/agentMessage/delta",
      params: { threadId: currentThreadId, turnId: currentTurnId, itemId, delta: assistantText.slice(0, 6) },
    });
    send({
      method: "item/agentMessage/delta",
      params: { threadId: currentThreadId, turnId: currentTurnId, itemId, delta: assistantText.slice(6) },
    });
    send({
      method: "item/completed",
      params: {
        threadId: currentThreadId,
        turnId: currentTurnId,
        item: { id: itemId, type: "agentMessage", text: assistantText,
          ...(review && scenario === "review-commentary" ? { phase: "commentary" } :
            review && scenario === "review-stale-delta" ? { phase: "final_answer" } : {}) },
      },
    });
    if (scenario === "split-and-replay") {
      // Duplicate item/completed must be deduplicated by the host
      send({
        method: "item/completed",
        params: {
          threadId: currentThreadId,
          turnId: currentTurnId,
          item: { id: itemId, type: "agentMessage", text: assistantText },
        },
      });
    }
  }
  send({
    method: "turn/completed",
    params: {
      threadId: currentThreadId,
      turn: {
        id: currentTurnId,
        status,
        items: [],
        error: status === "failed" ? { message: "fixture simulated failure" } : null,
      },
    },
  });
}

function handleIncoming(msg: Record<string, unknown>): void {
  const id = msg.id as string | number | undefined;
  const method = typeof msg.method === "string" ? msg.method : undefined;
  const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;

  if (id !== undefined && !method) {
    // Response to server->client request (e.g. approvals)
    trace({ event: "server_request_reply", id, result: msg.result, error: msg.error });
    if (pendingApprovalReqId !== null && String(id) === String(pendingApprovalReqId)) {
      const kind = pendingApprovalKind;
      pendingApprovalReqId = null;
      pendingApprovalKind = null;
      const result = (msg.result && typeof msg.result === "object" ? msg.result : {}) as Record<string, unknown>;
      if (kind === "permissions") {
        const perms = result.permissions && typeof result.permissions === "object"
          ? Object.keys(result.permissions as Record<string, unknown>)
          : [];
        if (perms.length > 0) {
          completeTurn("failed");
          return;
        }
        completeTurn("completed", "Permissions escalation denied; continued within workspace sandbox.");
        return;
      }
      const decision = String(result.decision ?? "");
      if (decision === "cancel") {
        completeTurn("interrupted");
        return;
      }
      if (decision === "decline") {
        completeTurn("completed", "Action declined by user; finished without applying requested side effect.");
        return;
      }
      if (decision === "accept") {
        if (kind === "file") {
          writeFileSync(join(process.cwd(), "approved-change.txt"), "approved file change\n", "utf8");
        }
        completeTurn("completed", `Approved (${kind}) and completed turn cleanly.`);
        return;
      }
      completeTurn("failed");
    }
    return;
  }

  trace({ event: "rpc_request", id, method, params, cwd: process.cwd() });

  if (method === "initialize") {
    initialized = true;
    sendResult(id!, {
      userAgent: "codex/0.169.0-alpha.11.1",
      platformOs: process.platform === "win32" ? "windows" : process.platform,
    });
    return;
  }
  if (method === "initialized") {
    return;
  }
  if (!initialized) {
    if (id !== undefined) sendError(id, -32600, "Not initialized");
    return;
  }

  if (method === "account/read") {
    accountReads++;
    if (scenario === "account-hang") return;
    if ((["account-routing-retry", "account-routing-auth"].includes(scenario) && accountReads === 1) ||
        scenario === "account-routing-down") {
      sendError(id!, -32603, "workspace routing discovery timed out");
      return;
    }
    if (scenario === "account-other-error") {
      sendError(id!, -32603, "other operation timed out");
      return;
    }
    if (scenario === "account-unauthorized") {
      sendError(id!, -32001, "workspace routing discovery timed out");
      return;
    }
    if (scenario === "account-routing-retry") {
      // Notifications and duplicate replies must not fulfill the new read.
      send({ method: "account/updated", params: { authMode: null } });
      sendResult(Number(id) - 1, { account: null, requiresOpenaiAuth: true });
    }
    if (scenario === "auth-required" || scenario === "account-routing-auth") {
      sendResult(id!, { account: null, requiresOpenaiAuth: true });
    } else {
      sendResult(id!, {
        account: { type: "chatgpt", email: "fixture@example.invalid", planType: "plus" },
        requiresOpenaiAuth: false,
      });
    }
    return;
  }

  if (method === "thread/name/set") {
    sendResult(id!, {});
    return;
  }
  if (method === "thread/start" || method === "thread/resume") {
    if (method === "thread/resume" && scenario === "resume-unavailable") {
      sendError(id!, -32002, "thread not found on native store");
      return;
    }
    if (method === "thread/resume" && scenario === "resume-active-writer") {
      sendError(id!, -32600, "thread " + params.threadId + " already has an active writer");
      return;
    }
    if (typeof params.threadId === "string" && params.threadId) {
      currentThreadId = params.threadId;
    } else {
      currentThreadId = `thr-${scenario}-${Date.now()}-${randomUUID().slice(0, 8)}`;
    }
    const sandboxMode = String(params.sandbox ?? "workspace-write");
    const policy =
      scenario === "unsafe-policy"
        ? {
            approvalPolicy: "never",
            sandbox: { type: "dangerFullAccess", networkAccess: true },
          }
        : sandboxMode === "read-only"
          ? {
              approvalPolicy: "on-request",
              sandbox: { type: "readOnly", networkAccess: false },
            }
          : {
              approvalPolicy: "on-request",
              sandbox: {
                type: "workspaceWrite",
                writableRoots: [String(params.cwd ?? process.cwd())],
                networkAccess: false,
              },
            };

    const reqCwd = String(params.cwd ?? process.cwd());
    const topCwd = scenario === "equiv-cwd" ? reqCwd.replace(/\\/g, "/").replace(/^[A-Z]:/, (m) => m.toLowerCase()) : reqCwd;
    const threadCwd =
      scenario === "wrong-cwd-start" || (scenario === "wrong-cwd-resume" && method === "thread/resume")
        ? "D:/unrelated-project"
        : topCwd;
    const respModel =
      scenario === "wrong-model-start" || (scenario === "wrong-model-resume" && method === "thread/resume")
        ? "unrequested-other-model"
        : String(params.model ?? "gpt-5.3-codex");

    lastThreadCwd = threadCwd;
    lastThreadModel = respModel;
    lastThreadPath = computeRolloutPath(currentThreadId);
    const exposeThreadPathOnStart = Boolean(lastThreadPath) && scenario !== "rollout-via-thread-read";

    sendResult(id!, {
      thread: {
        id: currentThreadId,
        cwd: threadCwd,
        ...(exposeThreadPathOnStart ? { path: lastThreadPath } : {}),
      },
      cwd: topCwd,
      model: respModel,
      approvalsReviewer: scenario === "unsafe-policy" ? "auto_review" : "user",
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
    });
    return;
  }

  if (method === "thread/read") {
    const reqThreadId = typeof params.threadId === "string" ? params.threadId : currentThreadId;
    sendResult(id!, {
      thread: {
        id: reqThreadId,
        cwd: lastThreadCwd,
        ...(lastThreadPath ? { path: lastThreadPath } : {}),
      },
    });
    return;
  }

  if (method === "model/list") {
    if (scenario === "missing-catalog") {
      sendError(id!, -32601, "unsupported model/list");
      return;
    }
    if (scenario === "current-catalog") {
      const first = !params.cursor;
      const model = {
        id: first ? "codex-current" : "codex-other",
        isDefault: !first,
        supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
        defaultReasoningEffort: "medium",
      };
      setTimeout(() => sendResult(id!, { data: [model], nextCursor: first ? "page2" : null }), first ? 500 : 100);
      return;
    }
    const customModelsRaw = process.env.PA_CODEX_FIXTURE_MODELS;
    let models: Array<{ id: string; efforts: string[]; defaultEffort: string | null }> = [
      { id: "gpt-5.3-codex", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "medium" },
    ];
    if (customModelsRaw) {
      try {
        const parsed = JSON.parse(customModelsRaw) as unknown;
        if (Array.isArray(parsed)) {
          models = parsed as typeof models;
        }
      } catch {
        /* fallback */
      }
    }
    sendResult(id!, { models });
    return;
  }

  if (method === "turn/start") {
    turnCounter += 1;
    currentTurnId = `turn-${process.pid}-${randomUUID().slice(0, 8)}-${turnCounter}`;
    turnActive = false;

    if (scenario === "lost-receipt") {
      // Simulate lost stdout receipt right after turn/start reaches server
      trace({ event: "lost_receipt_exit", threadId: currentThreadId, turnId: currentTurnId });
      process.exit(0);
    }

    if (scenario === "fail-all") {
      sendResult(id!, {
        turn: { id: currentTurnId, status: "inProgress", items: [], error: null },
      });
      turnActive = true;
      send({
        method: "turn/started",
        params: { threadId: currentThreadId, turn: { id: currentTurnId, status: "inProgress", items: [] } },
      });
      activeTimer = setTimeout(() => {
        completeTurn("failed");
      }, 20);
      return;
    }

    if (scenario === "fail-second-turn" || scenario === "unknown-first-turn") {
      const globalTurn = nextGlobalTurnNumber();
      sendResult(id!, {
        turn: { id: currentTurnId, status: "inProgress", items: [], error: null },
      });
      turnActive = true;
      send({
        method: "turn/started",
        params: { threadId: currentThreadId, turn: { id: currentTurnId, status: "inProgress", items: [] } },
      });
      if (scenario === "unknown-first-turn" && globalTurn === 1) {
        trace({ event: "unknown_exit", globalTurn, threadId: currentThreadId, turnId: currentTurnId });
        setTimeout(() => process.exit(1), 20);
        return;
      }
      if (scenario === "fail-second-turn" && globalTurn >= 2) {
        activeTimer = setTimeout(() => {
          completeTurn("failed");
        }, 20);
        return;
      }
      activeTimer = setTimeout(() => {
        completeTurn("completed", `Fixture turn #${globalTurn} (${scenario}) for thread ${currentThreadId}`);
      }, 20);
      return;
    }

    if (scenario === "late-unknown-id") {
      sendResult("unknown-req-999", { bogus: true });
    }

    sendResult(id!, {
      turn: { id: currentTurnId, status: "inProgress", items: [], error: null },
    });

    if (scenario === "startup-race" || scenario === "active-cancel" || scenario === "never-started") {
      if (scenario === "active-cancel") startCancellableTurn();
      activeTimer = setTimeout(() => {
        completeTurn("completed", "Timed out waiting for interrupt");
      }, 60_000);
      return;
    }

    turnActive = true;
    const receiptEffort =
      scenario === "turn-effort-receipt"
        ? (typeof params.effort === "string" ? params.effort : "high")
        : scenario === "turn-effort-mismatch"
          ? "high"
          : scenario === "idless-turn-started-plus-valid"
            ? "low"
            : undefined;
    if (scenario === "foreign-turn-effort") {
      send({
        method: "turn/started",
        params: {
          threadId: "thr-foreign-999",
          turn: { id: "turn-foreign-999", status: "inProgress", items: [], effort: "xhigh" },
        },
      });
    }
    if (scenario === "idless-turn-started-effort" || scenario === "idless-turn-started-plus-valid") {
      send({
        method: "turn/started",
        params: {
          threadId: currentThreadId,
          turn: { status: "inProgress", items: [], effort: "xhigh" },
        },
      });
    }
    send({
      method: "turn/started",
      params: {
        threadId: currentThreadId,
        turn: {
          id: currentTurnId,
          status: "inProgress",
          items: [],
          ...(scenario === "rpc-conflict-fields"
            ? { effort: "high", reasoningEffort: "low" }
            : receiptEffort
              ? { effort: receiptEffort }
              : {}),
        },
      },
    });
    writeRolloutForScenario(currentTurnId);

    if (scenario === "malformed") {
      setTimeout(() => {
        process.stdout.write("{invalid-json-frame\n");
      }, 20);
      return;
    }

    if (scenario === "split-and-replay") {
      // Foreign thread noise that MUST NOT land in this turn's conversation
      send({
        method: "item/agentMessage/delta",
        params: { threadId: "thr-foreign-other", turnId: currentTurnId, itemId: "foreign-1", delta: "FOREIGN_LEAK" },
      });
      send({
        method: "item/completed",
        params: {
          threadId: currentThreadId,
          turnId: "turn-foreign-99",
          item: { id: "foreign-2", type: "agentMessage", text: "WRONG_TURN_LEAK" },
        },
      });
    }

    if (scenario === "unsupported-server-request") {
      const reqId = 7001;
      send({
        id: reqId,
        method: "item/unsupportedTool/requestApproval",
        params: { threadId: currentThreadId, turnId: currentTurnId, itemId: "item-unsup-1" },
      });
      activeTimer = setTimeout(() => {
        completeTurn("completed", "Continued after rejecting unsupported server request.");
      }, 80);
      return;
    }

    if (scenario === "approval-command" || scenario === "approval-file" || scenario === "approval-permissions") {
      pendingApprovalReqId = scenario === "approval-permissions" ? "srv-perm-1" : 9001;
      pendingApprovalKind =
        scenario === "approval-command"
          ? "command"
          : scenario === "approval-file"
            ? "file"
            : "permissions";
      const srvMethod =
        pendingApprovalKind === "command"
          ? "item/commandExecution/requestApproval"
          : pendingApprovalKind === "file"
            ? "item/fileChange/requestApproval"
            : "item/permissions/requestApproval";
      const srvParams =
        pendingApprovalKind === "command"
          ? {
              threadId: currentThreadId,
              turnId: currentTurnId,
              itemId: "item-cmd-1",
              command: "git status",
              cwd: process.cwd(),
            }
          : pendingApprovalKind === "file"
            ? {
                threadId: currentThreadId,
                turnId: currentTurnId,
                itemId: "item-file-1",
                grantRoot: process.cwd(),
                reason: "Write approved-change.txt",
              }
            : {
                threadId: currentThreadId,
                turnId: currentTurnId,
                itemId: "item-perm-1",
                reason: "Needs full network and outside workspace writes",
                permissions: { network: { enabled: true } },
              };
      send({ id: pendingApprovalReqId, method: srvMethod, params: srvParams });
      return;
    }

    if (scenario === "interrupt-clean" || scenario === "interrupt-ack-only") {
      activeTimer = setTimeout(() => {
        completeTurn("completed", "Timed out waiting for interrupt");
      }, 60_000);
      return;
    }

    if (scenario === "write-candidate") {
      writeFileSync(join(process.cwd(), "codex-output.txt"), "generated by codex fixture\n", "utf8");
    }

    const inputItems = Array.isArray(params.input) ? params.input : [];
    const promptText =
      inputItems[0] && typeof inputItems[0] === "object" && typeof (inputItems[0] as Record<string, unknown>).text === "string"
        ? String((inputItems[0] as Record<string, unknown>).text)
        : "";
    const completeDelayMs = scenario === "budget-delay" ? 3000 : 30;
    let replyText = `Fixture reply (${scenario}) for thread ${currentThreadId}: ${promptText}`;
    if (scenario === "message-phases") {
      const items = [
        { id: "progress", type: "agentMessage", phase: "commentary", text: "进度" },
        { id: "partial", type: "agentMessage", phase: "partial_answer", text: "中途建议" },
      ];
      for (const item of items) send({ method: "item/completed", params: {
        threadId: currentThreadId, turnId: currentTurnId, item,
      } });
      if (promptText === "terminal") items.push({ id: "result", type: "agentMessage", phase: "final_answer", text: "最终结论" });
      send({ method: "turn/completed", params: { threadId: currentThreadId, turn: {
        id: currentTurnId, status: "completed", error: null, items,
      } } });
      return;
    }
    if (scenario === "watch-approved" && promptText.includes("USER CONFIRMATION: NONE") &&
        promptText.includes("PLAN REVIEW APPROVED") && promptText.includes("[Collaboration Planning Turn")) {
      replyText = "已核对逐文件范围和验收要求。\nUSER CONFIRMATION: NONE\nPLAN REVIEW APPROVED";
    }
    if (promptText.includes("[Independent Read-Only Verification Review]")) {
      if (scenario === "review-rejected") {
        replyText = "REVIEW REJECTED: required acceptance criteria not met. Do not apply.";
      } else if (scenario === "review-ambiguous") {
        replyText = "No decision available.";
      } else if (scenario === "review-example-pending") {
        replyText = "A decision is pending. The words REVIEW APPROVED are only an example, not my decision.";
      } else {
        replyText = "REVIEW APPROVED";
      }
    }
    activeTimer = setTimeout(() => {
      completeTurn("completed", replyText);
    }, completeDelayMs);
    return;
  }

  if (method === "turn/interrupt") {
    if (["startup-race", "active-cancel", "never-started"].includes(scenario) && !turnActive) {
      sendError(id!, -32600, "no active turn to interrupt");
      trace({ event: "fixture_no_active_turn", id, threadId: currentThreadId, turnId: currentTurnId });
      // Only the first rejected interrupt releases the startup barrier.
      if (scenario === "startup-race") startCancellableTurn();
      return;
    }
    if (scenario === "interrupt-ack-only") {
      sendResult(id!, {});
      return;
    }
    sendResult(id!, {});
    completeTurn("interrupted");
    return;
  }

  if (id !== undefined) {
    sendError(id, -32601, `Method not found: ${String(method)}`);
  }
}
