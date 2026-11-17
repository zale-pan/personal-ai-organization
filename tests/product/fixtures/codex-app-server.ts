import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const rawArgs = process.argv.slice(2);
const hasVersionFlag = rawArgs.includes("--version");
const posArgs = rawArgs.filter((arg) => arg !== "--version");
const scenario = process.env.PA_TEST_CODEX_SCENARIO || posArgs[0] || "ready";
const tracePath = process.env.PA_TEST_CODEX_TRACE || posArgs[1] || "";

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
let currentThreadId = scenario.startsWith("thread-") ? scenario : `thr-${scenario}-1`;
let currentTurnId = "";
let turnCounter = 0;
let turnActive = false;
let pendingApprovalReqId: string | number | null = null;
let pendingApprovalKind: "command" | "file" | "permissions" | null = null;
let activeTimer: NodeJS.Timeout | null = null;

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

function completeTurn(status: "completed" | "failed" | "interrupted", assistantText?: string): void {
  if (activeTimer) {
    clearTimeout(activeTimer);
    activeTimer = null;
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
        item: { id: itemId, type: "agentMessage", text: assistantText },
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
    if (scenario === "auth-required") {
      sendResult(id!, { account: null, requiresOpenaiAuth: true });
    } else {
      sendResult(id!, {
        account: { type: "chatgpt", email: "fixture@example.invalid", planType: "plus" },
        requiresOpenaiAuth: false,
      });
    }
    return;
  }

  if (method === "thread/start" || method === "thread/resume") {
    if (method === "thread/resume" && scenario === "resume-unavailable") {
      sendError(id!, -32002, "thread not found on native store");
      return;
    }
    if (typeof params.threadId === "string" && params.threadId) {
      currentThreadId = params.threadId;
    } else {
      currentThreadId = `thr-${scenario}-${Date.now()}`;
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

    sendResult(id!, {
      thread: { id: currentThreadId, cwd: threadCwd },
      cwd: topCwd,
      model: respModel,
      approvalsReviewer: scenario === "unsafe-policy" ? "auto_review" : "user",
      approvalPolicy: policy.approvalPolicy,
      sandbox: policy.sandbox,
    });
    return;
  }

  if (method === "turn/start") {
    turnCounter += 1;
    currentTurnId = `turn-${process.pid}-${turnCounter}`;
    turnActive = false;

    if (scenario === "lost-receipt") {
      // Simulate lost stdout receipt right after turn/start reaches server
      trace({ event: "lost_receipt_exit", threadId: currentThreadId, turnId: currentTurnId });
      process.exit(0);
    }

    if (scenario === "late-unknown-id") {
      sendResult("unknown-req-999", { bogus: true });
    }

    sendResult(id!, {
      turn: { id: currentTurnId, status: "inProgress", items: [], error: null },
    });

    if (scenario === "startup-race" || scenario === "active-cancel" || scenario === "never-started") {
      if (scenario !== "never-started") {
        const delayMs = scenario === "startup-race" ? 350 : 0;
        setTimeout(() => {
          turnActive = true;
          trace({ event: "fixture_turn_started", threadId: currentThreadId, turnId: currentTurnId });
          send({
            method: "turn/started",
            params: {
              threadId: currentThreadId,
              turn: { id: currentTurnId, status: "inProgress", items: [] },
            },
          });
        }, delayMs);
      }
      activeTimer = setTimeout(() => {
        completeTurn("completed", "Timed out waiting for interrupt");
      }, 60_000);
      return;
    }

    turnActive = true;
    send({
      method: "turn/started",
      params: {
        threadId: currentThreadId,
        turn: { id: currentTurnId, status: "inProgress", items: [] },
      },
    });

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
    activeTimer = setTimeout(() => {
      completeTurn("completed", `Fixture reply (${scenario}) for thread ${currentThreadId}: ${promptText}`);
    }, 30);
    return;
  }

  if (method === "turn/interrupt") {
    if (["startup-race", "active-cancel", "never-started"].includes(scenario) && !turnActive) {
      sendError(id!, -32600, "no active turn to interrupt");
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
