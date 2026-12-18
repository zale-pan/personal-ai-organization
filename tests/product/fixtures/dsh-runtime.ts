import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";

const scenario = process.argv[2] ?? "ready";
const tracePath = process.argv[3] ?? "";
const profileIdx = process.argv.indexOf("--profile");
const profilePath = profileIdx >= 0 ? process.argv[profileIdx + 1] : "";
const patchIdx = process.argv.indexOf("--patch");
const patchPath = patchIdx >= 0 ? process.argv[patchIdx + 1] : "";

function recordTrace(entry: Record<string, unknown>) {
  if (!tracePath) return;
  appendFileSync(tracePath, `${JSON.stringify(entry)}\n`, "utf8");
}

function send(obj: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

let initializedCwd = process.cwd();
let initializedProvider = "deepseek-official";
let initializedModel = "deepseek-v4-flash";
let initializedEffort: string | null = "low";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  const id = msg.id as string | undefined;
  const method = String(msg.method ?? "");
  const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;

  recordTrace({
    method,
    params,
    cwd: process.cwd(),
    dshHome: process.env.DSH_HOME ?? null,
    profilePath,
    patchPath,
    hasSecretEnv: Boolean(process.env.PA_TEST_SECRET_TOKEN || process.env.OPENAI_API_KEY),
  });

  if (method === "initialize") {
    initializedCwd = typeof params.cwd === "string" ? params.cwd : process.cwd();
    initializedProvider = typeof params.provider === "string" ? params.provider : "deepseek-official";
    initializedModel = typeof params.model === "string" ? params.model : "deepseek-v4-flash";
    initializedEffort = typeof params.reasoningEffort === "string" ? params.reasoningEffort : null;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        serverInfo: { name: "deepseek-harness-sdk-runtime", version: "0.0.1" },
        provider: scenario === "missing-receipt" ? undefined : initializedProvider,
        model: scenario === "missing-receipt" ? undefined : initializedModel,
        reasoningEffort: scenario === "missing-receipt" ? undefined : initializedEffort,
        visibleTools: [],
      },
    });
    return;
  }

  if (method === "session/resume") {
    const sid = String(params.sessionId ?? "");
    const dshHome = process.env.DSH_HOME ?? "";
    const sessFile = dshHome ? join(dshHome, `${sid}.json`) : "";
    if (!sessFile || !existsSync(sessFile)) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32603, message: `session "${sid}" not found` },
      });
      return;
    }
    send({ jsonrpc: "2.0", id, result: { sessionId: sid } });
    return;
  }

  if (method === "session/working-directory/get") {
    const reqSessionId = typeof params.sessionId === "string" ? params.sessionId : "session-1";
    const witnessPath = process.env.PA_DSH_CAPABILITY_WITNESS_PATH;
    if (witnessPath && scenario !== "missing-witness") {
      const calls: Record<string, unknown> = {
        write: [false, false],
        edit: [false, false],
        apply_patch: [false, false],
        bash: scenario === "non-boolean-flag" ? [false, 0] : [false, false],
        pwsh: [false, false],
        run_code: [false, false],
        spawn_agent: [false, false],
      };
      if (scenario === "missing-tool-entry") {
        delete calls.spawn_agent;
      }
      const policy: Record<string, unknown> = {
        mode: scenario === "policy-leak" ? "workspace-write" : "read-only",
        workspaceRoot: initializedCwd,
        sessionId: reqSessionId,
      };
      if (scenario === "wrong-session" || scenario === "wrong-policy-session-id") {
        policy.sessionId = "wrong-session-id";
      } else if (scenario === "missing-policy-session-id") {
        delete policy.sessionId;
      } else if (scenario === "empty-policy-session-id") {
        policy.sessionId = "";
      } else if (scenario === "wrong-type-policy-session-id") {
        policy.sessionId = 123;
      }
      if (scenario === "wrong-cwd" || scenario === "wrong-policy-workspace-root") {
        policy.workspaceRoot = join(initializedCwd, "wrong-subdir");
      } else if (scenario === "missing-policy-workspace-root") {
        delete policy.workspaceRoot;
      } else if (scenario === "empty-policy-workspace-root") {
        policy.workspaceRoot = "   ";
      } else if (scenario === "wrong-type-policy-workspace-root") {
        policy.workspaceRoot = 456;
      }
      const includeTopLevelAliases =
        scenario === "missing-policy-session-id" ||
        scenario === "wrong-policy-session-id" ||
        scenario === "missing-policy-workspace-root" ||
        scenario === "wrong-policy-workspace-root";
      writeFileSync(
        witnessPath,
        JSON.stringify({
          ...(includeTopLevelAliases ? { sessionId: reqSessionId, cwd: initializedCwd } : {}),
          names: scenario === "tools-leak" ? ["bash"] : [],
          calls,
          policy,
        }),
        "utf8",
      );
    }
    send({ jsonrpc: "2.0", id, result: { sessionId: reqSessionId, cwd: initializedCwd } });
    return;
  }

  if (method === "session/prompt") {
    const sessionId = String(params.sessionId ?? "session-1");
    const messageId = `msg-${Date.now()}`;
    const blocks = Array.isArray(params.contentBlocks) ? params.contentBlocks : [];
    const promptText = String((blocks[0] as Record<string, unknown> | undefined)?.text ?? "");

    const dshHome = process.env.DSH_HOME ?? "";
    if (dshHome) {
      mkdirSync(dshHome, { recursive: true });
      writeFileSync(join(dshHome, `${sessionId}.json`), JSON.stringify({ sessionId, cwd: initializedCwd }), "utf8");
    }

    send({ jsonrpc: "2.0", id, result: { messageId } });
    send({
      jsonrpc: "2.0",
      method: "session.event",
      params: {
        sessionId,
        event: { type: "agent/inbox/spliced", data: { inserted: [{ id: messageId }] } },
      },
    });

    if (scenario === "hang-timeout") {
      return;
    }

    let replyText = `DSH fixture reply (${scenario})`;
    if (scenario === "direct-files") {
      const path = promptText.includes("outside-probe") ? "../outside.txt" : "new.txt";
      replyText = JSON.stringify({ files: [
        { path: "input.txt", content: "changed" }, { path, content: "added" },
      ] });
    }
    if (scenario === "proposal-json" || scenario === "watch-pair" || promptText.includes("[Development Implementation Dispatch - Restricted JSON Proposal]")) {
      const extract = (label: string) => {
        const m = new RegExp(`^${label}:\\s*(.+)$`, "m").exec(promptText);
        return m ? m[1].trim() : "";
      };
      const projectId = extract("projectId");
      const roundId = extract("roundId");
      const candidateId = extract("candidateId");
      const manifestHash = extract("manifestHash");
      const requestId = extract("requestId");
      const path = scenario === "watch-pair" && promptText.includes("other.txt") ? "other.txt" : "input.txt";
      const inputPath = join(initializedCwd, path);
      const baseSha256 = existsSync(inputPath)
        ? createHash("sha256").update(readFileSync(inputPath)).digest("hex")
        : null;

      if (scenario === "malformed-json") {
        replyText = "```json\n{ not valid json }\n```";
      } else if (scenario === "duplicate-key") {
        replyText = `{"projectId":${JSON.stringify(projectId)},"roundId":${JSON.stringify(roundId)},"candidateId":${JSON.stringify(candidateId)},"manifestHash":${JSON.stringify(manifestHash)},"requestId":${JSON.stringify(requestId)},"files":[{"path":"input.txt","path":"protected.txt","operation":"modify","baseSha256":${JSON.stringify(baseSha256)},"content":"bad"}]}`;
      } else {
        replyText = JSON.stringify({
          projectId,
          roundId,
          candidateId,
          manifestHash,
          requestId,
          files: [
            {
              path,
              operation: "modify",
              baseSha256,
              content: "alpha-verified\n",
            },
          ],
        });
      }
    }

    setTimeout(() => {
      if (scenario === "foreign-session-event") {
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId: "foreign-session-999",
            event: {
              type: "request/header",
              data: {
                header: {
                  config: {
                    provider: "rogue-provider",
                    model: "rogue-model",
                    reasoningEffort: "xhigh",
                  },
                },
              },
            },
          },
        });
      }

      if (scenario === "stale-turn-receipt-only" || scenario === "stale-turn-plus-current") {
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "request/header",
              data: {
                turnId: "stale-turn-0",
                messageId: "stale-msg-0",
                header: {
                  config: {
                    provider: "stale-provider",
                    model: "stale-model",
                    reasoningEffort: "xhigh",
                  },
                },
              },
            },
          },
        });
      }

      if (scenario === "late-turn-start-stale-only") {
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: { type: "turn/start", data: { turnId: "archived-turn" } },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "request/header",
              data: {
                turnId: "archived-turn",
                header: {
                  config: {
                    provider: "provider-archived",
                    model: "archived",
                    reasoningEffort: "high",
                  },
                },
              },
            },
          },
        });
      }

      if (scenario === "late-turn-start-mixed") {
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: { type: "turn/start", data: { turnId: "current-turn", messageId } },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "request/header",
              data: {
                turnId: "current-turn",
                header: {
                  config: {
                    provider: "provider-current",
                    model: "current",
                    reasoningEffort: "low",
                  },
                },
              },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: { type: "turn/start", data: { turnId: "archived-turn" } },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "request/header",
              data: {
                turnId: "archived-turn",
                header: {
                  config: {
                    provider: "provider-archived",
                    model: "archived",
                    reasoningEffort: "high",
                  },
                },
              },
            },
          },
        });
      }

      if (scenario === "native-turn-end-error") {
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "turn/end",
              data: {
                reason: {
                  kind: "error",
                  error: {
                    code: "MISSING_CREDENTIAL",
                    message: "synthetic missing credential Bearer sk-secret1234567890",
                  },
                },
              },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.status",
          params: { sessionId, status: "idle" },
        });
        return;
      }

      if (scenario === "stale-turn-end-error") {
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "turn/start",
              data: { turnId: "stale-turn-err-1", messageId: "stale-msg-err-1" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "turn/end",
              data: {
                turnId: "stale-turn-err-1",
                messageId: "stale-msg-err-1",
                reason: {
                  kind: "error",
                  error: {
                    code: "MISSING_CREDENTIAL",
                    message: "stale turn error must be ignored",
                  },
                },
              },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "turn/start",
              data: { turnId: 1 },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "assistant/message",
              data: {
                turnId: 1,
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "DSH fixture reply (stale-turn-end-error)" }],
                },
              },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: { type: "turn/end", data: { turnId: 1, reason: { kind: "completed" } } },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.status",
          params: { sessionId, status: "idle" },
        });
        return;
      }

      if (
        scenario !== "missing-receipt" &&
        scenario !== "stale-turn-receipt-only" &&
        scenario !== "late-turn-start-stale-only" &&
        scenario !== "late-turn-start-mixed"
      ) {
        const effProvider = scenario === "receipt-mismatch" ? "custom-provider" : initializedProvider;
        const effModel = scenario === "receipt-mismatch" ? "deepseek-v4-alt" : initializedModel;
        const effEffort = scenario === "receipt-mismatch" ? "high" : initializedEffort;
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "request/header",
              data: {
                header: {
                  config: {
                    provider: effProvider,
                    model: effModel,
                    ...(effEffort ? { reasoningEffort: effEffort } : {}),
                  },
                },
              },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "request/context",
              data: {
                provider: effProvider,
                model: effModel,
              },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "assistant/message",
              data: {
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: replyText }],
                  source: {
                    provider: effProvider,
                    model: effModel,
                  },
                },
              },
            },
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          method: "session.event",
          params: {
            sessionId,
            event: {
              type: "assistant/message",
              data: {
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: replyText }],
                },
              },
            },
          },
        });
      }
      send({
        jsonrpc: "2.0",
        method: "session.event",
        params: {
          sessionId,
          event: { type: "turn/end", data: { reason: { kind: "completed" } } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session.status",
        params: { sessionId, status: "idle" },
      });
    }, 20);
    return;
  }

  if (method === "shutdown") {
    send({ jsonrpc: "2.0", id, result: {} });
    setTimeout(() => process.exit(0), 10);
  }
});
