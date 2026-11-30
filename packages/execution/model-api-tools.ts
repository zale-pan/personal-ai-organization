import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { canonicalJson } from "../collaboration/contracts.ts";
import type { WorkspaceStore } from "../workspace/project-store.ts";
import { killProcessTree, MAX_STREAM_BYTES, prepareOsCommandSpec } from "./backend.ts";
import { isPlainObject, pathEqualsCaseAware, pathIsInsideOrEqual } from "./codex-protocol.ts";
import type { ModelApiToolDefinition, ParsedModelToolCall } from "./model-api-codecs.ts";

const MAX_READ_FILE_BYTES = 65_536;
const DEFAULT_TOOL_COMMAND_TIMEOUT_MS = 30_000;

export interface ApprovedModelApiCommand {
  executable: string;
  argv: string[];
  cwd: string;
  timeoutMs?: number;
}

export interface FrozenWriteSpec {
  path: string;
  operation: "add" | "modify";
  baseSha256?: string | null;
}

export interface ModelApiToolExecutionContext {
  store: WorkspaceStore;
  backend: string;
  agentRequestId: string;
  runId: string;
  roleKind: "implementation" | "review" | "discussion";
  sandboxPolicyType: "workspaceWrite" | "readOnly";
  allowedReadRoots: string[];
  allowedReadRelPaths?: string[] | null;
  writableRoot: string | null;
  allowedWriteSpecs?: FrozenWriteSpec[] | null;
  allowedCommands: ApprovedModelApiCommand[];
  signal?: AbortSignal;
  onActiveChild?: (child: ChildProcess | null) => void;
}

export interface ModelApiToolExecutionResult {
  status: "completed" | "failed" | "unknown" | "rejected_mismatch";
  replayed: boolean;
  output: string;
  error: string | null;
  effectSummary?: Record<string, unknown>;
}

export function getModelApiToolDefinitions(
  roleKind: "implementation" | "review" | "discussion",
  sandboxPolicyType: "workspaceWrite" | "readOnly",
  hasApprovedCommands: boolean,
): ModelApiToolDefinition[] {
  const tools: ModelApiToolDefinition[] = [
    {
      name: "read_file",
      description: "Read a UTF-8 text file within the allowed workspace or candidate root.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative file path to read." },
        },
        required: ["path"],
        additionalProperties: false,
      },
    },
  ];
  if (roleKind === "implementation" && sandboxPolicyType === "workspaceWrite") {
    tools.push({
      name: "apply_patch",
      description: "Apply restricted add/modify file changes within the frozen writable root.",
      parameters: {
        type: "object",
        properties: {
          files: {
            type: "array",
            items: {
              type: "object",
              properties: {
                path: { type: "string" },
                operation: { type: "string", enum: ["add", "modify"] },
                content: { type: "string" },
                baseSha256: { type: "string" },
              },
              required: ["path", "operation", "content"],
              additionalProperties: false,
            },
          },
        },
        required: ["files"],
        additionalProperties: false,
      },
    });
  }
  if (hasApprovedCommands) {
    tools.push({
      name: "run_command",
      description: "Execute an exact pre-approved command with matching executable, argv, and cwd.",
      parameters: {
        type: "object",
        properties: {
          executable: { type: "string" },
          argv: { type: "array", items: { type: "string" } },
          cwd: { type: "string" },
        },
        required: ["executable", "argv", "cwd"],
        additionalProperties: false,
      },
    });
  }
  return tools;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function normalizeRelPath(rawPath: string): string {
  return rawPath.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function isInsideDotPersonalAgent(relPath: string): boolean {
  const parts = relPath.split("/").filter(Boolean);
  return parts.includes(".personal-agent") || parts.includes(".agent-local");
}

function resolveSafePathUnderRoots(rawPath: string, roots: string[]): { absPath: string; relPath: string } | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  for (const root of roots) {
    const resolvedRoot = resolve(root);
    const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(resolvedRoot, trimmed);
    if (!pathIsInsideOrEqual(candidate, resolvedRoot)) continue;
    const rel = normalizeRelPath(relative(resolvedRoot, candidate));
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || isInsideDotPersonalAgent(rel)) continue;
    return { absPath: candidate, relPath: rel };
  }
  return null;
}

function buildToolSanitizedEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string") continue;
    const upper = k.toUpperCase();
    if (
      upper.includes("API_KEY") ||
      upper.includes("SECRET") ||
      upper.includes("TOKEN") ||
      upper.includes("PASSWORD")
    ) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

function runApprovedCommand(
  cmd: ApprovedModelApiCommand,
  signal?: AbortSignal,
  onActiveChild?: (child: ChildProcess | null) => void,
): Promise<{ status: "completed" | "failed" | "unknown"; exitCode: number | null; stdout: string; stderr: string; error: string | null }> {
  return new Promise((resolvePromise) => {
    const spec = prepareOsCommandSpec({
      executable: cmd.executable,
      args: cmd.argv,
      cwd: cmd.cwd,
      env: buildToolSanitizedEnv(),
    });
    const timeoutMs = cmd.timeoutMs ?? DEFAULT_TOOL_COMMAND_TIMEOUT_MS;
    const specArgv = spec.argv ?? [cmd.executable, ...cmd.argv];
    const child = spawn(specArgv[0]!, specArgv.slice(1), {
      cwd: spec.cwd ?? cmd.cwd,
      env: spec.environment,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    onActiveChild?.(child);

    let stdout = "";
    let stderr = "";
    let aborted = false;
    let timedOut = false;
    let settled = false;

    const finish = (res: { status: "completed" | "failed" | "unknown"; exitCode: number | null; error: string | null }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      onActiveChild?.(null);
      resolvePromise({ ...res, stdout, stderr });
    };

    const onAbort = () => {
      aborted = true;
      if (child.pid) {
        void killProcessTree(child.pid).catch(() => undefined);
      } else {
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    };
    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        void killProcessTree(child.pid).catch(() => undefined);
      }
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (Buffer.byteLength(stdout, "utf8") < MAX_STREAM_BYTES) {
        stdout += chunk.toString("utf8");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (Buffer.byteLength(stderr, "utf8") < MAX_STREAM_BYTES) {
        stderr += chunk.toString("utf8");
      }
    });

    child.once("error", (err) => {
      finish({ status: "failed", exitCode: null, error: err.message });
    });

    child.once("close", (code) => {
      if (aborted) {
        finish({ status: "unknown", exitCode: code, error: "command aborted by cancellation" });
      } else if (timedOut) {
        finish({ status: "failed", exitCode: code, error: `command timed out after ${timeoutMs}ms` });
      } else if (code === 0) {
        finish({ status: "completed", exitCode: 0, error: null });
      } else {
        finish({ status: "failed", exitCode: code, error: `command exited with code ${String(code)}` });
      }
    });
  });
}

export async function executeModelApiToolCall(
  ctx: ModelApiToolExecutionContext,
  call: ParsedModelToolCall,
): Promise<ModelApiToolExecutionResult> {
  let parsedArgs: unknown;
  try {
    parsedArgs = JSON.parse(call.rawArguments);
  } catch {
    const errMsg = `invalid JSON arguments for tool '${call.name}'`;
    return {
      status: "failed",
      replayed: false,
      output: JSON.stringify({ ok: false, error: errMsg }),
      error: errMsg,
    };
  }
  if (!isPlainObject(parsedArgs)) {
    const errMsg = `tool '${call.name}' arguments must be a JSON object`;
    return {
      status: "failed",
      replayed: false,
      output: JSON.stringify({ ok: false, error: errMsg }),
      error: errMsg,
    };
  }

  const argsCanonical = canonicalJson(parsedArgs);
  const argsSha256 = sha256Text(argsCanonical);

  const existing = ctx.store.db
    .prepare(
      "SELECT id, args_sha256, state, result_json, error_message FROM model_api_tool_calls WHERE project_id = ? AND backend = ? AND agent_request_id = ? AND call_id = ?",
    )
    .get(ctx.store.projectId, ctx.backend, ctx.agentRequestId, call.callId) as
    | {
        id: string;
        args_sha256: string;
        state: "claimed" | "completed" | "failed" | "unknown";
        result_json: string | null;
        error_message: string | null;
      }
    | undefined;

  if (existing) {
    if (existing.args_sha256 !== argsSha256) {
      return {
        status: "rejected_mismatch",
        replayed: true,
        output: "",
        error: `tool call_id '${call.callId}' reused with mismatched arguments`,
      };
    }
    if (existing.state === "completed") {
      return {
        status: "completed",
        replayed: true,
        output: existing.result_json ?? "",
        error: null,
      };
    }
    if (existing.state === "failed") {
      return {
        status: "failed",
        replayed: true,
        output: existing.result_json ?? JSON.stringify({ ok: false, error: existing.error_message ?? "tool failed" }),
        error: existing.error_message,
      };
    }
    return {
      status: "unknown",
      replayed: true,
      output: "",
      error: `tool call_id '${call.callId}' has unresolved '${existing.state}' state; automatic retry blocked`,
    };
  }

  const claimId = randomUUID();
  const now = new Date().toISOString();
  ctx.store.db
    .prepare(
      "INSERT INTO model_api_tool_calls (id, project_id, backend, agent_request_id, run_id, call_id, tool_name, args_sha256, args_json, state, result_json, error_message, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', NULL, NULL, ?, ?)",
    )
    .run(claimId, ctx.store.projectId, ctx.backend, ctx.agentRequestId, ctx.runId, call.callId, call.name, argsSha256, argsCanonical, now, now);

  const finalizeClaim = (
    state: "completed" | "failed" | "unknown",
    resultJson: string | null,
    errorMessage: string | null,
  ) => {
    ctx.store.db
      .prepare("UPDATE model_api_tool_calls SET state = ?, result_json = ?, error_message = ?, updated_at = ? WHERE id = ?")
      .run(state, resultJson, errorMessage, new Date().toISOString(), claimId);
  };

  if (call.name === "read_file") {
    const rawPath = typeof parsedArgs.path === "string" ? parsedArgs.path : "";
    const resolved = resolveSafePathUnderRoots(rawPath, ctx.allowedReadRoots);
    if (
      !resolved ||
      (ctx.allowedReadRelPaths && !ctx.allowedReadRelPaths.includes(resolved.relPath)) ||
      !existsSync(resolved.absPath) ||
      !statSync(resolved.absPath).isFile()
    ) {
      const errMsg = `read_file rejected or missing path '${rawPath}'`;
      const out = JSON.stringify({ ok: false, error: errMsg });
      finalizeClaim("failed", out, errMsg);
      return { status: "failed", replayed: false, output: out, error: errMsg };
    }
    const buf = readFileSync(resolved.absPath);
    const text = buf.subarray(0, MAX_READ_FILE_BYTES).toString("utf8");
    finalizeClaim("completed", text, null);
    return {
      status: "completed",
      replayed: false,
      output: text,
      error: null,
      effectSummary: { tool: "read_file", path: resolved.relPath, bytes: Buffer.byteLength(text, "utf8") },
    };
  }

  if (call.name === "apply_patch") {
    if (ctx.roleKind !== "implementation" || ctx.sandboxPolicyType !== "workspaceWrite" || !ctx.writableRoot) {
      const errMsg = `apply_patch forbidden for role '${ctx.roleKind}' / policy '${ctx.sandboxPolicyType}'`;
      const out = JSON.stringify({ ok: false, error: errMsg });
      finalizeClaim("failed", out, errMsg);
      return { status: "failed", replayed: false, output: out, error: errMsg };
    }
    if (!ctx.allowedWriteSpecs || ctx.allowedWriteSpecs.length === 0) {
      const errMsg = "apply_patch rejected: missing frozen dispatch write allowlist";
      const out = JSON.stringify({ ok: false, error: errMsg });
      finalizeClaim("failed", out, errMsg);
      return { status: "failed", replayed: false, output: out, error: errMsg };
    }
    const files = Array.isArray(parsedArgs.files) ? parsedArgs.files : null;
    if (!files || files.length === 0) {
      const errMsg = "apply_patch requires non-empty 'files' array";
      const out = JSON.stringify({ ok: false, error: errMsg });
      finalizeClaim("failed", out, errMsg);
      return { status: "failed", replayed: false, output: out, error: errMsg };
    }

    const planned: Array<{ absPath: string; relPath: string; op: "add" | "modify"; content: string }> = [];
    for (const f of files) {
      if (!isPlainObject(f)) {
        const errMsg = "apply_patch file entry must be an object";
        const out = JSON.stringify({ ok: false, error: errMsg });
        finalizeClaim("failed", out, errMsg);
        return { status: "failed", replayed: false, output: out, error: errMsg };
      }
      const op = f.operation === "add" || f.operation === "modify" ? f.operation : null;
      const rawPath = typeof f.path === "string" ? f.path : "";
      const content = typeof f.content === "string" ? f.content : null;
      if (!op || !rawPath || content === null) {
        const errMsg = "apply_patch entry missing valid path, operation (add|modify), or content";
        const out = JSON.stringify({ ok: false, error: errMsg });
        finalizeClaim("failed", out, errMsg);
        return { status: "failed", replayed: false, output: out, error: errMsg };
      }
      const resolved = resolveSafePathUnderRoots(rawPath, [ctx.writableRoot]);
      if (!resolved) {
        const errMsg = `apply_patch path '${rawPath}' escapes writableRoot`;
        const out = JSON.stringify({ ok: false, error: errMsg });
        finalizeClaim("failed", out, errMsg);
        return { status: "failed", replayed: false, output: out, error: errMsg };
      }
      const frozenSpec = ctx.allowedWriteSpecs.find((s) => normalizeRelPath(s.path) === resolved.relPath);
      if (!frozenSpec) {
        const errMsg = `apply_patch path '${resolved.relPath}' not in frozen allowlist`;
        const out = JSON.stringify({ ok: false, error: errMsg });
        finalizeClaim("failed", out, errMsg);
        return { status: "failed", replayed: false, output: out, error: errMsg };
      }
      if (frozenSpec.operation !== op) {
        const errMsg = `apply_patch operation '${op}' disagrees with frozen '${frozenSpec.operation}' for '${resolved.relPath}'`;
        const out = JSON.stringify({ ok: false, error: errMsg });
        finalizeClaim("failed", out, errMsg);
        return { status: "failed", replayed: false, output: out, error: errMsg };
      }
      const exists = existsSync(resolved.absPath);
      if (op === "add" && exists) {
        const errMsg = `apply_patch add target already exists: '${resolved.relPath}'`;
        const out = JSON.stringify({ ok: false, error: errMsg });
        finalizeClaim("failed", out, errMsg);
        return { status: "failed", replayed: false, output: out, error: errMsg };
      }
      if (op === "modify") {
        if (!exists) {
          const errMsg = `apply_patch modify target missing: '${resolved.relPath}'`;
          const out = JSON.stringify({ ok: false, error: errMsg });
          finalizeClaim("failed", out, errMsg);
          return { status: "failed", replayed: false, output: out, error: errMsg };
        }
        const expectedBase = typeof frozenSpec.baseSha256 === "string" ? frozenSpec.baseSha256.trim().toLowerCase() : "";
        if (!expectedBase) {
          const errMsg = `apply_patch modify missing frozen baseSha256 for '${resolved.relPath}'`;
          const out = JSON.stringify({ ok: false, error: errMsg });
          finalizeClaim("failed", out, errMsg);
          return { status: "failed", replayed: false, output: out, error: errMsg };
        }
        const currentHash = createHash("sha256").update(readFileSync(resolved.absPath)).digest("hex");
        if (currentHash !== expectedBase) {
          const errMsg = `apply_patch baseSha256 drift for '${resolved.relPath}'`;
          const out = JSON.stringify({ ok: false, error: errMsg });
          finalizeClaim("failed", out, errMsg);
          return { status: "failed", replayed: false, output: out, error: errMsg };
        }
        if (typeof f.baseSha256 === "string" && f.baseSha256.trim() && f.baseSha256.trim().toLowerCase() !== expectedBase) {
          const errMsg = `apply_patch proposal baseSha256 mismatch for '${resolved.relPath}'`;
          const out = JSON.stringify({ ok: false, error: errMsg });
          finalizeClaim("failed", out, errMsg);
          return { status: "failed", replayed: false, output: out, error: errMsg };
        }
      }
      planned.push({ absPath: resolved.absPath, relPath: resolved.relPath, op, content });
    }

    for (const item of planned) {
      mkdirSync(dirname(item.absPath), { recursive: true });
      writeFileSync(item.absPath, item.content, "utf8");
    }
    const out = JSON.stringify({
      ok: true,
      applied: planned.map((p) => ({ path: p.relPath, operation: p.op, bytes: Buffer.byteLength(p.content, "utf8") })),
    });
    finalizeClaim("completed", out, null);
    return {
      status: "completed",
      replayed: false,
      output: out,
      error: null,
      effectSummary: { tool: "apply_patch", files: planned.map((p) => p.relPath) },
    };
  }

  if (call.name === "run_command") {
    const executable = typeof parsedArgs.executable === "string" ? parsedArgs.executable : "";
    const argv = Array.isArray(parsedArgs.argv) && parsedArgs.argv.every((a) => typeof a === "string") ? parsedArgs.argv : null;
    const cwd = typeof parsedArgs.cwd === "string" ? parsedArgs.cwd : "";
    if (!executable || !argv || !cwd) {
      const errMsg = "run_command requires executable, argv string[], and cwd";
      const out = JSON.stringify({ ok: false, error: errMsg });
      finalizeClaim("failed", out, errMsg);
      return { status: "failed", replayed: false, output: out, error: errMsg };
    }
    const resolvedRequestCwd =
      ctx.allowedReadRoots[0] && !isAbsolute(cwd) ? resolve(ctx.allowedReadRoots[0], cwd) : resolve(cwd);
    const matched = ctx.allowedCommands.find(
      (c) =>
        pathEqualsCaseAware(c.executable, executable) &&
        c.argv.length === argv.length &&
        c.argv.every((a, i) => a === argv[i]) &&
        pathEqualsCaseAware(c.cwd, resolvedRequestCwd),
    );
    if (!matched) {
      const errMsg = `unapproved run_command '${executable}'`;
      const out = JSON.stringify({ ok: false, error: errMsg });
      finalizeClaim("failed", out, errMsg);
      return { status: "failed", replayed: false, output: out, error: errMsg };
    }
    const cmdRes = await runApprovedCommand(matched, ctx.signal, ctx.onActiveChild);
    const out = JSON.stringify({
      ok: cmdRes.status === "completed",
      exitCode: cmdRes.exitCode,
      stdout: cmdRes.stdout,
      stderr: cmdRes.stderr,
      ...(cmdRes.error ? { error: cmdRes.error } : {}),
    });
    finalizeClaim(cmdRes.status, out, cmdRes.error);
    return {
      status: cmdRes.status,
      replayed: false,
      output: out,
      error: cmdRes.error,
      effectSummary: { tool: "run_command", executable: matched.executable, exitCode: cmdRes.exitCode },
    };
  }

  const errMsg = `unknown tool '${call.name}'`;
  const out = JSON.stringify({ ok: false, error: errMsg });
  finalizeClaim("failed", out, errMsg);
  return { status: "failed", replayed: false, output: out, error: errMsg };
}
