import childProcess, { type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, type Stats } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { killProcessTree } from "./backend.ts";

type Request = {
  executable: string;
  model: string;
  instruction: string;
  data: unknown;
  signal: AbortSignal;
};
type Result = { text: string; inputTokens: number; outputTokens: number };

const MAX_PROMPT = 256 * 1024;
const MAX_OUTPUT = 512 * 1024;
const TIMEOUT = 120_000;
const windows = process.platform === "win32";
const binary = windows ? "codex.exe" : "codex";
const failed = () => new Error("本机 Codex 请求未完成，请检查登录状态和模型。");
const cancelled = () => new DOMException("已取消本机 Codex 请求。", "AbortError");

function local(path: string) {
  return isAbsolute(path) && (!windows || /^[A-Za-z]:[\\/]/.test(path));
}

// The host supplies its probed CLI, never an executable from a project or a prompt.
// Windows Store packages can be installed on another drive through a junction.
export function resolveCodexWatchExecutable(path: string): string | undefined {
  try {
    if (!local(path) || basename(path).toLowerCase() !== binary || !lstatSync(path).isFile()) return undefined;
    const canonical = realpathSync.native(path);
    if (local(canonical) && basename(canonical).toLowerCase() === binary) return canonical;
  } catch { /* invalid or unavailable local installation */ }
  return undefined;
}

export function isCodexWatchModel(model: string): boolean {
  return typeof model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(model);
}

function isolatedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "SystemRoot", "WINDIR",
    "USER", "USERNAME", "LANG", "LC_ALL", "CODEX_HOME"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (env.CODEX_HOME && !local(env.CODEX_HOME)) throw failed();
  env.PATH = windows ? join(env.SystemRoot!, "System32") : "/usr/bin:/bin";
  return env;
}

function tempRoot() {
  const root = realpathSync.native(tmpdir());
  const home = realpathSync.native(homedir());
  if (!local(root)) throw failed();
  for (const project of [process.cwd(), process.env.PA_PROJECT_ROOT]) {
    if (!project || !existsSync(project)) continue;
    const rel = relative(realpathSync.native(project), root);
    if (!isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel)) throw failed();
  }
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".personal-agent")) || existsSync(join(dir, ".git")) ||
        (dir !== home && existsSync(join(dir, ".codex")))) throw failed();
    if (dirname(dir) === dir) return root;
  }
}

function removeTemp(root: string, cwd: string, created: Stats) {
  const current = lstatSync(cwd);
  if (!current.isDirectory() || current.dev !== created.dev || current.ino !== created.ino ||
      dirname(cwd) !== root || !basename(cwd).startsWith("atelier-watch-") || realpathSync.native(cwd) !== cwd) {
    throw failed();
  }
  rmSync(cwd, { recursive: true, maxRetries: 3, retryDelay: 50 });
}

function argumentsFor(model: string) {
  const disabled = ["shell_tool", "unified_exec", "apps", "plugins", "computer_use", "image_generation",
    "shell_snapshot", "view_image", "multi_agent", "multi_agent_v2", "hooks", "memories", "js_repl", "code_mode"];
  const config = ['web_search="disabled"', 'model_reasoning_effort="low"', 'approval_policy="never"',
    "project_doc_max_bytes=0", "skills.include_instructions=false", "memories.use_memories=false",
    "memories.generate_memories=false"];
  return ["exec", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check", "--no-subagents",
    "--sandbox", "read-only", ...disabled.flatMap(feature => ["--disable", feature]),
    ...config.flatMap(value => ["-c", value]), "--model", model, "--json", "-"];
}

function object(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key));
}

type Reader<T> = { write(chunk: Buffer): void; stderr?(chunk: Buffer): void; finish(): T };

function chatGptStatus(): Reader<void> {
  // login status has no --ignore-user-config switch. Match the file store
  // used by exec's default config, without reading or copying any credentials.
  const expected = Buffer.from("Logged in using ChatGPT");
  let bytes = Buffer.alloc(0);
  return {
    write() { throw failed(); },
    stderr(chunk) {
      if (bytes.length + chunk.length > expected.length + 2) throw failed();
      bytes = Buffer.concat([bytes, chunk]);
      const prefix = bytes.subarray(0, expected.length);
      if (!prefix.equals(expected.subarray(0, prefix.length))) throw failed();
    },
    finish() {
      if (!/^Logged in using ChatGPT(?:\r?\n)?$/.test(bytes.toString())) throw failed();
    },
  };
}

// Accept only the four-event text response. Reject tools, intermediate messages,
// duplicate answers, error or reconnect events, and extra output even after success.
function responseReader(): Reader<Result> {
  let step = 0;
  let text = "";
  let result: Result | undefined;
  const decode = new TextDecoder("utf-8", { fatal: true });
  const line = (raw: Buffer) => {
    const entry: unknown = JSON.parse(decode.decode(raw));
    if (step === 0 && object(entry, ["type", "thread_id"]) && entry.type === "thread.started" &&
        typeof entry.thread_id === "string" && entry.thread_id.trim()) {
      step++;
    } else if (step === 1 && object(entry, ["type"]) && entry.type === "turn.started") {
      step++;
    } else if (step === 2 && object(entry, ["type", "item"]) && entry.type === "item.completed") {
      const item = entry.item;
      if (!object(item, ["id", "type", "phase", "text"]) || item.type !== "agent_message" ||
          typeof item.id !== "string" || !item.id.trim() || (item.phase !== undefined && item.phase !== "final_answer") ||
          typeof item.text !== "string" || !item.text.trim()) throw failed();
      text = item.text;
      step++;
    } else if (step === 3 && object(entry, ["type", "usage"]) && entry.type === "turn.completed") {
      const usage = entry.usage;
      if (!object(usage, ["input_tokens", "cached_input_tokens", "cache_write_input_tokens",
        "output_tokens", "reasoning_output_tokens"]) ||
          Object.values(usage).some(n => typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) ||
          typeof usage.input_tokens !== "number" || usage.input_tokens < 1 ||
          typeof usage.output_tokens !== "number" || usage.output_tokens < 1) throw failed();
      result = { text, inputTokens: usage.input_tokens, outputTokens: usage.output_tokens };
      step++;
    } else throw failed();
  };
  let remainder = Buffer.alloc(0);
  let bytes = 0;
  return {
    write(chunk: Buffer) {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT) throw failed();
      const raw = Buffer.concat([remainder, chunk]);
      let from = 0;
      for (let end = raw.indexOf(10); end !== -1; end = raw.indexOf(10, from)) {
        line(raw.subarray(from, end));
        from = end + 1;
      }
      remainder = raw.subarray(from);
    },
    finish() {
      if (remainder.length) line(remainder);
      if (!result) throw failed();
      return result;
    },
  };
}

function exchange<T>(child: ChildProcessWithoutNullStreams, prompt: string, signal: AbortSignal, reader: Reader<T>, limit: number) {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let errors = 0;
    const timeout = setTimeout(() => void stop(), limit);
    const abort = () => void stop();
    const cleanup = () => {
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    };
    async function stop() {
      if (settled) return;
      cleanup();
      child.stdin.destroy();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        let guard: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            killProcessTree(child.pid, 3_000),
            new Promise<void>(done => { guard = setTimeout(done, 4_000); }),
          ]);
        } catch { /* fallback below */ }
        finally { clearTimeout(guard); }
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      reject(signal.aborted ? cancelled() : failed());
    }
    child.on("error", () => void stop());
    child.stdin.on("error", () => void stop());
    child.stdout.on("error", () => void stop());
    child.stderr.on("error", () => void stop());
    child.stderr.on("data", (chunk: Buffer) => {
      if (settled) return;
      errors += chunk.length;
      if (errors > MAX_OUTPUT) return void stop();
      try { reader.stderr?.(chunk); } catch { void stop(); }
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (settled) return;
      try { reader.write(chunk); } catch { void stop(); }
    });
    child.once("close", (code, termination) => {
      if (settled) return;
      if (signal.aborted || code !== 0 || termination) return void stop();
      try {
        const answer = reader.finish();
        cleanup();
        resolve(answer);
      } catch { void stop(); }
    });
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) return abort();
    child.stdin.end(prompt);
  });
}

export async function runCodexWatch({ executable, model, instruction, data, signal }: Request): Promise<Result> {
  if (signal.aborted) throw cancelled();
  try {
    if (!isCodexWatchModel(model) || !instruction.trim()) throw failed();
    const json = JSON.stringify(data);
    const prompt = instruction + "\n\n" + json;
    if (!json || Buffer.byteLength(prompt) > MAX_PROMPT) throw failed();
    const path = resolveCodexWatchExecutable(executable);
    if (!path) throw failed();
    const binaryIdentity = () => {
      const file = lstatSync(path, { bigint: true });
      if (!file.isFile()) throw failed();
      return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join("|");
    };
    const identity = binaryIdentity();
    const env = isolatedEnv();
    const root = tempRoot();
    const cwd = mkdtempSync(join(root, "atelier-watch-"));
    const created = lstatSync(cwd);
    try {
      if (signal.aborted || !created.isDirectory() || realpathSync.native(cwd) !== cwd) throw failed();
      const launch = (args: string[]) => childProcess.spawn(path, args, {
        cwd, env, shell: false, windowsHide: true, detached: !windows, stdio: "pipe",
      });
      await exchange(launch(["login", "status", "-c", 'cli_auth_credentials_store="file"']), "", signal, chatGptStatus(), 15_000);
      if (signal.aborted || readdirSync(cwd).length || realpathSync.native(cwd) !== cwd ||
          binaryIdentity() !== identity) throw failed();
      return await exchange(launch(argumentsFor(model)), prompt, signal, responseReader(), TIMEOUT);
    } finally {
      removeTemp(root, cwd, created);
    }
  } catch {
    throw signal.aborted ? cancelled() : failed();
  }
}
