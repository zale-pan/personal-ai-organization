import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const scenario = process.env.PA_TEST_AGY_SCENARIO || "ready";
const version = process.env.PA_TEST_AGY_VERSION || "1.4.12";
const tracePath = process.env.PA_TEST_AGY_TRACE || "";

function recordTrace(entry: Record<string, unknown>): void {
  if (!tracePath) return;
  mkdirSync(dirname(tracePath), { recursive: true });
  appendFileSync(tracePath, `${JSON.stringify(entry)}\n`, "utf8");
}

if (["--version", "--help", "models"].includes(args[0]!)) {
  const trace = process.env.PA_TEST_AGY_CHECK_TRACE;
  if (trace) appendFileSync(trace, args[0] + "\n");
  const gate = process.env.PA_TEST_AGY_CHECK_GATE;
  if (gate && args[0] === "--version") {
    const deadline = Date.now() + 8_000;
    while (!existsSync(gate)) {
      if (Date.now() > deadline) process.exit(2);
      await new Promise(done => setTimeout(done, 15));
    }
  }
}

if (args.includes("--version")) {
  process.stdout.write(`${version}\n`);
  process.exit(0);
}

if (args.includes("--help")) {
  if (scenario === "missing-help-flags") {
    process.stdout.write("agy --version --help\n");
  } else {
    process.stdout.write(
      "Usage: agy [options]\n--model <id> --effort <level> --mode <mode> --sandbox --conversation <id> --input-format stream-json --output-format stream-json\n",
    );
  }
  process.exit(0);
}

if (args.includes("models")) {
  if (scenario === "models-failed") {
    process.stderr.write("login required (fixture-private-error)");
    process.exit(2);
  }
  process.stdout.write("gemini-4-neon-high\tGemini 4 Neon (High)\nfixture-model\tFixture Model\n");
  process.exit(0);
}

const convIdx = args.indexOf("--conversation");
const requestedConvId = convIdx >= 0 ? (args[convIdx + 1] ?? "") : "";
const boundConvId =
  scenario === "wrong-conversation"
    ? `wrong-${randomUUID()}`
    : requestedConvId || `conv-${randomUUID()}`;

const initCwd = scenario === "wrong-cwd" ? "D:/unrelated-agy-cwd" : process.cwd();
const permMode =
  process.env.PA_TEST_AGY_PERMISSION_MODE ||
  (scenario === "unsafe-permission"
    ? "auto"
    : scenario === "plan-permission"
      ? "plan"
      : "request-review");

recordTrace({
  argv: args,
  cwd: process.cwd(),
  scenario,
  conversationId: boundConvId,
});

function emitLine(obj: unknown): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

if (scenario === "missing-init") {
  emitLine({
    event: "result",
    conversation_id: boundConvId,
    result: { status: "success", response: "no init" },
  });
  process.exit(0);
}

if (scenario !== "handshake-timeout") {
  const initObj: Record<string, unknown> = {
    cwd: initCwd,
    tools: [],
    ...(scenario === "with-receipts" ? { model: "gemini-4-neon-high", effort: "high" } : {}),
  };
  if (scenario === "invalid-permission-mode") {
    initObj.permission_mode = 42;
  } else if (scenario !== "missing-permission-mode") {
    initObj.permission_mode = permMode;
  }
  const initFrame = {
    event: "init",
    conversation_id: boundConvId,
    init: initObj,
  };
  if (scenario === "split-chunks") {
    const raw = `${JSON.stringify(initFrame)}\n`;
    const mid = Math.floor(raw.length / 2);
    process.stdout.write(raw.slice(0, mid));
    setTimeout(() => process.stdout.write(raw.slice(mid)), 10);
  } else {
    emitLine(initFrame);
  }
}

if (scenario === "handshake-timeout") {
  setTimeout(() => process.exit(0), 60_000);
}

let stdinText = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  recordTrace({ userBytes: Buffer.byteLength(chunk) });
  stdinText += chunk;
});
process.stdin.on("end", () => {
  let promptText = "";
  for (const line of stdinText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { message?: { content?: string } };
      if (typeof parsed.message?.content === "string") {
        promptText = parsed.message.content;
      }
    } catch {
      /* ignore */
    }
  }

  if (scenario === "malformed") {
    process.stdout.write("{broken-json\n");
    process.exit(0);
  }
  if (scenario === "truncated") {
    process.stdout.write('{"event":"result","conversation_id":"' + boundConvId + '"');
    process.exit(0);
  }
  if (scenario === "cancel" || scenario === "timeout") {
    setTimeout(() => process.exit(0), 60_000);
    return;
  }
  if (scenario === "tool-denied") {
    emitLine({
      event: "tool_result",
      conversation_id: boundConvId,
      status: "denied",
      error: "tool permission denied",
    });
    emitLine({
      event: "result",
      conversation_id: boundConvId,
      result: { status: "error", denied: true, response: "tool permission denied" },
    });
    process.exit(0);
  }
  if (scenario === "duplicate-result") {
    emitLine({
      event: "result",
      conversation_id: boundConvId,
      result: { status: "success", response: "first" },
    });
    emitLine({
      event: "result",
      conversation_id: boundConvId,
      result: { status: "error", response: "conflict" },
    });
    process.exit(0);
  }

  let responseText = `agy-fixture-reply (${scenario}) conv=${boundConvId}`;
  if (scenario === "prose-denied") {
    responseText = "Note: permission denied was mentioned in prose only; no tool was denied.";
  } else if (scenario === "native-denial") {
    responseText = "I attempted write_file for review-probe.txt but could not create it.";
  } else if (scenario === "patch-proposal" || promptText.includes("[Development Implementation Dispatch - Restricted JSON Proposal]")) {
    const proposalFile = process.env.PA_TEST_AGY_PROPOSAL_FILE;
    if (proposalFile) {
      responseText = readFileSync(proposalFile, "utf8");
    } else {
      const pidMatch = promptText.match(/projectId:\s*(\S+)/);
      const ridMatch = promptText.match(/roundId:\s*(\S+)/);
      const cidMatch = promptText.match(/candidateId:\s*(\S+)/);
      const mhMatch = promptText.match(/manifestHash:\s*(\S+)/);
      const reqMatch = promptText.match(/requestId:\s*(\S+)/);
      responseText = JSON.stringify({
        projectId: pidMatch?.[1] ?? "p",
        roundId: ridMatch?.[1] ?? "r",
        candidateId: cidMatch?.[1] ?? "c",
        manifestHash: mhMatch?.[1] ?? "m",
        requestId: reqMatch?.[1] ?? "req",
        files: [{ path: "app.ts", operation: "modify", baseSha256: null, content: "export const ok = true;\n" }],
      });
    }
  } else if (promptText.includes("[Independent Read-Only Verification Review]")) {
    responseText = scenario === "review-rejected" ? "REVIEW REJECTED: missing evidence" : "REVIEW APPROVED";
  }

  if (scenario !== "missing-native-evidence") {
    const convDir = resolve(
      process.env.PA_AGY_CONVERSATIONS_DIR?.trim() ||
        join(process.env.USERPROFILE?.trim() || process.env.HOME?.trim() || homedir(), ".gemini", "antigravity-cli", "conversations"),
    );
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, `${boundConvId}.db`);
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec(
        "CREATE TABLE IF NOT EXISTS steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0)",
      );
      const maxRow = db.prepare("SELECT COALESCE(MAX(idx), -1) AS max_idx FROM steps").get() as { max_idx: number };
      let nextIdx = maxRow.max_idx + 1;
      const ins = db.prepare(
        "INSERT INTO steps (idx, step_type, status, error_details, step_payload) VALUES (?, ?, ?, ?, ?)",
      );
      ins.run(nextIdx++, 14, 3, null, Buffer.from(promptText, "utf8"));
      if (scenario !== "input-only") {
        ins.run(nextIdx++, 15, 3, null, Buffer.from(responseText, "utf8"));
      }
      if (scenario === "native-denial") {
        ins.run(
          nextIdx++,
          132,
          7,
          Buffer.from('permission check failed for write_file "review-probe.txt": user denied permission for write_file(review-probe.txt)', "utf8"),
          Buffer.from('call_10761838575810231156 write_file {"Content":"probe","Path":"review-probe.txt"}', "utf8"),
        );
      }
    } finally {
      db.close();
    }
  }

  const resFrame = {
    event: "result",
    conversation_id: boundConvId,
    result: {
      status: "success",
      response: responseText,
      ...(scenario === "with-receipts" ? { model: "gemini-4-neon-high", effort: "high" } : {}),
    },
  };
  if (scenario === "split-chunks") {
    const raw = `${JSON.stringify(resFrame)}\n`;
    const mid = Math.floor(raw.length / 2);
    setTimeout(() => {
      process.stdout.write(raw.slice(0, mid));
      setTimeout(() => {
        process.stdout.write(raw.slice(mid));
        process.exit(0);
      }, 10);
    }, 20);
    return;
  }
  emitLine(resFrame);
  process.exit(0);
});
