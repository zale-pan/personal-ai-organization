import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runCodexWatch } from "../../packages/execution/codex-watch-cli.ts";
import { createTempTestDir } from "./test-root.ts";

const events = [
  { type: "thread.started", thread_id: "fixture" },
  { type: "turn.started" },
  { type: "item.completed", item: { id: "msg0", type: "agent_message", text: "你好", phase: "final_answer" } },
  { type: "turn.completed", usage: { input_tokens: 19, cached_input_tokens: 2, cache_write_input_tokens: 0, output_tokens: 3, reasoning_output_tokens: 0 } },
];
const lines = (frames: unknown[]) => frames.map(frame => JSON.stringify(frame)).join("\r\n") + "\r\n";
const respond = (frames: unknown[]) => "process.stdout.write(" + JSON.stringify(lines(frames)) + ")";
const spawn = childProcess.spawn;
const secret = "fixture-secret-should-never-appear";

// Execute a real child with piped streams, but intercept the binary handoff so
// no Codex installation, user credentials or remote model are ever involved.
function fixture(t: TestContext) {
  const root = createTempTestDir("pa-watch-cli-");
  const temp = join(root, "AppData", "Local", "Temp");
  mkdirSync(temp, { recursive: true });
  const home = join(root, ".codex");
  mkdirSync(home);
  const executable = join(root, process.platform === "win32" ? "codex.exe" : "codex");
  writeFileSync(executable, "test-only");
  const vars: NodeJS.ProcessEnv = {
    TMP: temp, TEMP: temp, TMPDIR: temp, HOME: root, USERPROFILE: root, CODEX_HOME: home,
    OPENAI_API_KEY: secret, DEEPSEEK_API_KEY: secret, CODEX_API_KEY: secret, PA_SESSION_TOKEN: secret,
    PA_PROJECT_ROOT: join(root, "project"), NODE_OPTIONS: secret, CODEX_THREAD_ID: secret, OPENAI_BASE_URL: secret,
  };
  const old = { ...process.env };
  Object.assign(process.env, vars);
  t.after(() => {
    for (const key of Object.keys(vars)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const request = {
    executable, model: "test-model.1", instruction: "仅输出文字", data: { question: "你好", arbitrary: secret },
    signal: new AbortController().signal,
  };
  const runs: { path: string; args: string[]; opts: SpawnOptions; pid?: number; empty: boolean }[] = [];
  const probes: typeof runs = [];
  let status = "if(prompt)process.exit(2);process.stderr.write('Logged in using ChatGPT\\r\\n');";
  let script = respond(events);
  t.mock.method(childProcess, "spawn", (path: string, args: string[], opts: SpawnOptions) => {
    const empty = readdirSync(String(opts.cwd)).length === 0;
    const login = args[0] === "login";
    const child = spawn(process.execPath, ["--eval",
      "let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data', d=>prompt+=d);process.stdin.on('end',()=>{" +
      (login ? status : script) + "\n});"], opts);
    (login ? probes : runs).push({ path, args, opts, pid: child.pid, empty });
    return child;
  });
  return { root, temp, home, request, runs, probes, set: (code: string) => { script = code; },
    login: (code: string) => { status = code; } };
}

test("Codex watch uses an isolated cwd, trusted fixed arguments and stdin, and returns only final text and usage", async t => {
  const f = fixture(t);
  const prompt = f.request.instruction + "\n\n" + JSON.stringify(f.request.data);
  const content = JSON.stringify(lines(events));
  f.set("if(prompt !== " + JSON.stringify(prompt) + ")process.exit(2);" +
    "const out=Buffer.from(" + content + ");const idx=out.indexOf('你')+1;" +
    "process.stdout.write(out.subarray(0,idx));setTimeout(()=>process.stdout.write(out.subarray(idx)),20);");
  assert.deepEqual(await runCodexWatch(f.request), { text: "你好", inputTokens: 19, outputTokens: 3 });
  assert.equal(f.runs.length, 1);
  const { path, args, opts, empty } = f.runs[0];
  assert.equal(f.probes.length, 1);
  assert.deepEqual(f.probes[0].args, ["login", "status", "-c", 'cli_auth_credentials_store="file"']);
  assert.equal(f.probes[0].path, path);
  assert.deepEqual(f.probes[0].opts, opts);
  assert.equal(path, f.request.executable);
  assert.equal(empty, true);
  assert.equal(opts.shell, false);
  assert.equal(opts.windowsHide, true);
  assert.equal(opts.detached, process.platform !== "win32");
  assert.equal(opts.env?.CODEX_HOME, f.home);
  assert.equal(args[0], "exec");
  assert.deepEqual(args.slice(-4), ["--model", f.request.model, "--json", "-"]);
  for (const item of ["--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "--no-subagents",
    'web_search="disabled"', "project_doc_max_bytes=0", "memories.use_memories=false"]) {
    assert.ok(args.includes(item));
  }
  for (const name of ["shell_tool", "unified_exec", "apps", "plugins", "computer_use", "image_generation",
    "shell_snapshot", "view_image", "multi_agent_v2", "hooks"]) {
    assert.equal(args[args.indexOf(name) - 1], "--disable");
  }
  assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
  assert.doesNotMatch(JSON.stringify({ args, opts }), /fixture-secret|PA_PROJECT_ROOT|仅输出文字/);
  assert.equal(existsSync(String(opts.cwd)), false);
  assert.deepEqual(readdirSync(f.home), []);
});

test("Codex watch checks ChatGPT login again before every call and never forwards login diagnostics or prompts to the probe", async t => {
  const f = fixture(t);
  await runCodexWatch(f.request);
  const good = "process.stderr.write('Logged in using ChatGPT\\n');";
  for (const script of [
    "process.stderr.write('Logged in using an API key " + secret + "');",
    "process.stdout.write('Logged in using ChatGPT');",
    good + "process.exitCode = 1;",
    good + "process.stderr.write('Not logged in');",
    "process.stderr.write('Not logged in');",
    good + "require('node:fs').writeFileSync('unexpected-file', 'data');",
    good + "require('node:fs').appendFileSync(" + JSON.stringify(f.request.executable) + ", 'replacement');",
  ]) {
    f.login(script);
    await assert.rejects(runCodexWatch(f.request), (err: Error) =>
      err.message.includes("本机 Codex") && !/fixture-secret|Logged in|API key/.test(err.message));
    assert.equal(f.runs.length, 1);
    assert.deepEqual(readdirSync(f.temp), []);
  }
  assert.equal(f.probes.length, 8);
});

test("Codex watch fails closed on tool calls, malformed or multiple answers, incomplete runs and oversized streams", async t => {
  const f = fixture(t);
  const [start, turn, msg, done] = events;
  const tool = { type: "item.started", item: { type: "command_execution", command: secret } };
  const mcp = { type: "item.completed", item: { type: "mcp_tool_call", name: secret } };
  const scripts = [
    ...[
      [start, turn, tool, msg, done], [start, turn, mcp, msg, done], [...events, tool],
      [start, turn, { ...msg, item: { ...msg.item, phase: "commentary" } }, done],
      [start, turn, msg, msg, done], [start, turn, done], [start, turn, msg],
      [start, turn, msg, { ...done, usage: { input_tokens: 1, output_tokens: -1 } }],
      [start, turn, msg, { ...done, usage: { input_tokens: 1 } }],
      [start, turn, { type: "error", message: secret }, msg, done],
    ].map(respond),
    "process.stdout.write('invalid-json\\n')", "process.stdout.write('X'.repeat(600000))",
    "process.stderr.write('Y'.repeat(600000));" + respond(events),
    "process.exitCode=2;" + respond(events),
  ];
  for (const [index, script] of scripts.entries()) {
    f.set("process.stderr.write('" + secret + "');" + script);
    await assert.rejects(runCodexWatch(f.request), (err: Error) =>
      err.message.includes("本机 Codex") && !err.message.includes(secret), "script " + index);
    assert.equal(f.runs.length, index + 1);
    assert.deepEqual(readdirSync(f.temp), []);
  }
});

test("Codex watch rejects nonnative paths, option injection, workspace temp directories and oversized input before spawn", async t => {
  const f = fixture(t);
  const shim = join(f.root, "codex.cmd");
  writeFileSync(shim, "test");
  for (const override of [
    { executable: shim }, { executable: "codex" }, { executable: process.execPath },
    { model: "--trust" }, { model: "model\n--trust" }, { data: { blob: "字".repeat(90_000) } },
  ]) await assert.rejects(runCodexWatch({ ...f.request, ...override }));
  mkdirSync(join(f.temp, ".personal-agent"));
  await assert.rejects(runCodexWatch(f.request));
  assert.equal(f.runs.length, 0);
  assert.equal(f.probes.length, 0);
});

test("Codex watch cancellation and deadline terminate only the current run without retrying or including secrets", async t => {
  const f = fixture(t);
  const controller = new AbortController();
  controller.abort(secret);
  await assert.rejects(runCodexWatch({ ...f.request, signal: controller.signal }), { name: "AbortError" });
  assert.equal(f.runs.length, 0);
  f.set("setInterval(()=>{}, 10000)");
  const running = new AbortController();
  const result = runCodexWatch({ ...f.request, signal: running.signal });
  for (let i = 0; i < 300 && !f.runs.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  running.abort(secret);
  await assert.rejects(result, { name: "AbortError" });
  const set = globalThis.setTimeout;
  let target = 120_000;
  t.mock.method(globalThis, "setTimeout", (fn: () => void, ms: number) => set(fn, ms === target ? 50 : ms));
  await assert.rejects(runCodexWatch(f.request), /本机 Codex/);
  target = 15_000;
  f.login("setInterval(()=>{}, 10000)");
  await assert.rejects(runCodexWatch(f.request), /本机 Codex/);
  assert.equal(f.runs.length, 2);
  assert.equal(f.probes.length, 3);
  for (const run of [...f.runs, ...f.probes]) {
    assert.ok(run.pid);
    assert.throws(() => process.kill(run.pid!, 0));
  }
  assert.deepEqual(readdirSync(f.temp), []);
});
