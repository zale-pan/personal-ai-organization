import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";
import fs from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startServer, type WorkspaceHost } from "../../apps/local-server/http.ts";
import { HostLifecycle } from "../../apps/local-server/lifecycle.ts";
import { watchAttention } from "../../apps/local-server/delegation-controller.ts";
import { createTempTestDir } from "./test-root.ts";

const require = createRequire(import.meta.url);
const { DesktopServiceHost } = require("../../apps/desktop/service-host.cjs");
const {
  DesktopStateStore,
  STATE_FILENAME,
  LEGACY_STATE_FILENAME,
  makeDraftKey,
} = require("../../apps/desktop/state-store.cjs");

function makeTempDir(prefix: string): string {
  return createTempTestDir(prefix);
}

function writeFakeServerScript(dir: string, filename: string, body: string): string {
  const scriptPath = path.join(dir, filename);
  fs.writeFileSync(scriptPath, body, "utf8");
  return scriptPath;
}

test("DesktopServiceHost starts over loopback IPC, serves authenticated state, and shuts down cleanly releasing port", async () => {
  const tmp = makeTempDir("pa-desktop-life-");
  const webDist = path.join(tmp, "web-dist");
  fs.mkdirSync(webDist, { recursive: true });
  fs.writeFileSync(path.join(webDist, "index.html"), "<!doctype html><html><body>ok</body></html>", "utf8");

  const host = new DesktopServiceHost({
    isPackaged: false,
    nodeExecutable: process.execPath,
    serverRoot: process.cwd(),
    webDistDir: webDist,
    extraEnv: { PA_DESKTOP_DATA_ROOT: tmp, PA_AUTO_DISCOVER_BACKENDS: "0", PA_AUTO_ENABLE_TAILSCALE: "0" },
  });

  try {
    const started = await host.start();
    assert.equal(started.ok, true);
    assert.match(started.localUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(typeof started.sessionToken, "string");
    assert.ok(started.pid > 0);

    // Unauthenticated request rejected
    const unauth = await fetch(`${started.localUrl}/api/state`);
    assert.ok([401, 403].includes(unauth.status));

    // Authenticated lifecycle & state readback
    const authRes = await fetch(`${started.localUrl}/api/lifecycle`, {
      headers: { "x-pa-token": started.sessionToken },
    });
    assert.equal(authRes.status, 200);
    const lc = (await authRes.json()) as { phase: string; activity: { busy: boolean } };
    assert.equal(lc.phase, "running");
    assert.equal(lc.activity.busy, false);

    // A browser holds an event stream and can preconnect another socket that
    // has never sent an HTTP request. Both must drain before the parent exits.
    const eventStream = await fetch(started.localUrl + "/api/events", {
      headers: { "x-pa-token": started.sessionToken },
    });
    assert.equal(eventStream.status, 200);
    const idle = connect(Number(new URL(started.localUrl).port), "127.0.0.1");
    await once(idle, "connect");
    const stopped = await host.stop({ timeoutMs: 5_000 }).finally(() => idle.destroy());
    assert.equal(stopped.ok, true);
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.exitCode, 0);
    assert.equal(stopped.shutdownResult?.ok, true);
    assert.equal(host.getState().status, "stopped");

    let refused = false;
    try {
      await fetch(`${started.localUrl}/api/state`);
    } catch {
      refused = true;
    }
    assert.equal(refused, true);
  } finally {
    await host.stop({ force: true, timeoutMs: 2_000 });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("desktop drains the matching shutdown result after exit and ignores late service announcements", async () => {
  const tmp = makeTempDir("pa-desktop-drain-");
  const main = pathToFileURL(path.resolve("apps/local-server/main.ts")).href;
  // Make the real server's last write asynchronous and slower than its old
  // 20ms exit timer. Delivery and its completion callback stay coupled.
  const entry = writeFakeServerScript(tmp, "deferred-ipc.cjs", `
    const send = process.send.bind(process);
    process.send = (message, ...args) => {
      if (message.type !== "shutdown-result") return send(message, ...args);
      setTimeout(() => send(message, ...args), 60);
      return false;
    };
    void import(${JSON.stringify(main)});
  `);
  const host = new DesktopServiceHost({
    nodeExecutable: process.execPath, serverRoot: tmp, serverEntry: entry, webDistDir: tmp,
    extraEnv: { PA_DESKTOP_DATA_ROOT: tmp, PA_AUTO_DISCOVER_BACKENDS: "0", PA_AUTO_ENABLE_TAILSCALE: "0" },
  });
  try {
    const ready = await host.start();
    assert.equal(ready.ok, true);
    const child: ChildProcess = host.child;
    // Force the Windows order (exit → buffered message → close) on every
    // platform without relying on a slow or blocked Electron event loop.
    const listeners = child.listeners("message");
    child.removeAllListeners("message");
    child.on("message", (message, handle) => {
      const deliver = () => {
        for (const listener of listeners) listener.call(child, message, handle);
      };
      if (child.exitCode === null && child.signalCode === null) child.once("exit", deliver);
      else deliver();
    });
    const stopped = await host.stop({ timeoutMs: 5_000 });
    assert.equal(stopped.ok, true, stopped.message);
    assert.equal(stopped.shutdownResult.phase, "stopped");
    assert.equal(stopped.exitCode, 0);
    child.emit("message", { type: "ready", protocolVersion: 1, pid: child.pid, url: "http://127.0.0.1:1" });
    assert.equal(host.localUrl, ready.localUrl);
    assert.equal(host.status, "stopped");
    assert.equal(host.pendingRequests.size, 0);
  } finally {
    await host.stop({ force: true, timeoutMs: 2_000 });
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("HTTP shutdown preserves the response to an already accepted request", async () => {
  const running = await startServer({ store: null }, { token: "drain" });
  const url = new URL(running.url);
  const socket = connect(Number(url.port), url.hostname);
  const timeout = setTimeout(() => socket.destroy(), 5_000);
  try {
    await once(socket, "connect");
    // Expect: 100-continue establishes that the server has parsed the headers.
    socket.write([
      "POST /api/auth/pair HTTP/1.1", "Host: " + url.host, "Origin: " + url.origin,
      "Content-Type: application/json", "Content-Length: 2", "Expect: 100-continue", "", "",
    ].join("\r\n"));
    const [header] = await once(socket, "data");
    assert.match(header.toString(), /100 Continue/);
    let response = "";
    socket.on("data", data => { response += data.toString(); });
    const ended = once(socket, "end");
    const stopping = running.close();
    await new Promise(resolve => setTimeout(resolve, 30));
    socket.write("{}");
    await Promise.all([stopping, ended]);
    assert.match(response, /HTTP\/1\.1 401/);
  } finally {
    clearTimeout(timeout);
    socket.destroy();
    await running.close();
  }
});

test("watch attention only signals new handoffs and transitions owned by the current watch", () => {
  const events: boolean[] = [];
  const signal = watchAttention(active => events.push(active));
  const live = { id: "current", watching: true, attention: false, pending: ["existing"] };
  const paused = { ...live, watching: false };
  const needsOwner = { ...paused, attention: true };
  signal(needsOwner); // Reopened project with a persisted question.
  signal(live);
  signal(live);
  assert.deepEqual(events, []);
  signal({ ...live, pending: ["existing", "fresh"] });
  signal({ ...live, pending: ["fresh", "existing"] });
  signal({ ...live, pending: ["fresh"] });
  assert.deepEqual(events, [true]);
  signal({ ...live, pending: [] });
  signal({ ...live, pending: ["next"] });
  signal(paused);
  signal(needsOwner);
  assert.deepEqual(events, [true, false, true, false]);
  signal(live);
  signal(needsOwner);
  signal(needsOwner);
  signal(undefined); // Close or switch the project while waiting for the owner.
  signal(needsOwner);
  signal({ ...live, id: "another" });
  signal(needsOwner); // No active grant for this id.
  assert.deepEqual(events, [true, false, true, false, true, false]);
});

test("Windows taskbar reminders only flash in the background and clear on focus or shutdown", () => {
  const { taskbarReminder } = require("../../apps/desktop/main.cjs");
  const calls: boolean[] = [];
  let focused = true;
  let minimized = false;
  let destroyed = false;
  const win = () => ({
    flashFrame: (active: boolean) => calls.push(active),
    isFocused: () => focused, isDestroyed: () => destroyed, isMinimized: () => minimized,
  });
  const remind = taskbarReminder(win, "win32");
  remind(true);
  assert.deepEqual(calls, []);
  focused = false;
  taskbarReminder(win, "darwin")(true);
  assert.deepEqual(calls, []);
  remind(true);
  remind(true);
  focused = true;
  remind(false);
  remind(false);
  minimized = true;
  remind(true);
  remind(false);
  destroyed = true;
  remind(true);
  assert.deepEqual(calls, [true, false, true, false]);
});

test("desktop accepts boolean watch reminders only on the ready service channel", async () => {
  const tmp = makeTempDir("pa-desktop-reminder-");
  const events: boolean[] = [];
  const script = writeFakeServerScript(tmp, "desktop-alert.cjs", `
    const attention = {type:"watch-attention", protocolVersion:1, pid:process.pid, active:true};
    process.send(attention);
    process.send({ type:"ready", protocolVersion:1, pid:process.pid, url:"http://127.0.0.1:41001" });
    process.send({...attention, pid:0});
    process.send({...attention, active:"yes"});
    process.send({...attention, protocolVersion:9});
    process.send(attention);
    process.on("message", m => {
      if (m.type === "shutdown") {
        process.send({type:"shutdown-result", requestId:m.requestId, ok:true}, () => process.exit(0));
      } else process.send({ requestId:m.requestId, ok:true });
    });
  `);
  fs.writeFileSync(path.join(tmp, "index.html"), "ok");
  const service = new DesktopServiceHost({
    nodeExecutable: process.execPath, serverRoot: tmp, serverEntry: script, webDistDir: tmp,
    onWatchAttention: (active: boolean) => events.push(active),
  });
  try {
    assert.equal((await service.start()).ok, true);
    await service.sendIpcRequest({ type: "ping" });
    assert.deepEqual(events, [true]);
    await service.stop({ timeoutMs: 3_000 });
    assert.deepEqual(events, [true, false]);
  } finally {
    if (service.child) await service.stop({ force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("an idle watch offers an explicit window choice without turning the project busy or exposing diagnostics", async () => {
  const { watchCloseOptions, taskExitOptions } = require("../../apps/desktop/main.cjs");
  let watching = true;
  let busy = false;
  let unknown = false;
  const host = {
    store: { close() {} },
    delegations: { get busy() { return busy; }, watch: { get watching() { return watching; } }, close() { watching = false; } },
    queue: { list() {
      if (unknown) throw new Error("private diagnostic");
      return busy ? [{ state: "running" }] : [];
    }, close() {} },
    runs: { list: () => busy ? [{ state: "running" }] : [] },
  } as unknown as WorkspaceHost;
  const lifecycle = new HostLifecycle(host, async () => {});
  const idle = lifecycle.getActivity();
  assert.deepEqual(idle, { busy: false, watching: true, reasons: [] });
  const choice = watchCloseOptions(idle);
  assert.deepEqual(choice.buttons, ["最小化继续跟进", "暂停跟进并退出", "返回窗口"]);
  assert.equal(choice.defaultId, 0);
  assert.equal(choice.cancelId, 2);
  assert.equal(watchCloseOptions({ busy: false, reasons: [] }), null);
  busy = true;
  const working = lifecycle.getActivity();
  assert.equal(working.busy, true);
  assert.match(watchCloseOptions(working).detail, /尝试取消/);
  assert.doesNotMatch(JSON.stringify([watchCloseOptions(working), taskExitOptions(working)]), /active_|private/);
  unknown = true;
  const uncertain = lifecycle.getActivity();
  assert.equal(uncertain.unknown, true);
  assert.equal(watchCloseOptions(uncertain), null);
  assert.equal(taskExitOptions(uncertain).cancelId, 0);
  assert.equal(taskExitOptions(uncertain).title, "任务状态未知");
  assert.equal((await lifecycle.shutdown()).ok, true);
  assert.equal(watching, false);
  assert.equal(lifecycle.getActivity().watching, undefined);
});

test("shutdown checks activity, keeps missing status uncertain and closes all execution adapters", async () => {
  const service = new DesktopServiceHost();
  service.status = "ready";
  service.child = { connected: true };
  service.sendIpcRequest = async () => ({ ok: false, timedOut: true });
  const unknown = await service.queryActivity();
  assert.equal(unknown.busy, true);
  assert.equal(unknown.unknown, true);
  const closed: string[] = [];
  const adapter = (label: string) => ({ close: async () => { closed.push(label); } });
  const host = {
    store: { close: () => closed.push("store") },
    queue: { list: () => [{ state: "running" }], ...adapter("queue") },
    runs: { list: () => [{ state: "created" }] },
    codex: adapter("codex"), agy: adapter("agy"), dsh: adapter("dsh"),
    openAiApi: adapter("openAiApi"), deepSeekApi: adapter("deepSeekApi"),
  } as unknown as WorkspaceHost;
  const lifecycle = new HostLifecycle(host, async () => {});
  assert.deepEqual(lifecycle.getActivity(), { busy: true, reasons: ["active_queue_jobs:1", "active_runs:1"] });
  assert.equal((await lifecycle.shutdown({ cancelActive: true })).ok, true);
  assert.deepEqual(closed, ["queue", "codex", "agy", "dsh", "openAiApi", "deepSeekApi", "store"]);
});

test("DESK-F01: DesktopServiceHost.stop distinguishes cleanup failure, non-zero exit, missing result, disconnect, and forced timeout", async () => {
  const tmp = makeTempDir("pa-desktop-f01-");
  const webDist = path.join(tmp, "web-dist");
  fs.mkdirSync(webDist, { recursive: true });
  fs.writeFileSync(path.join(webDist, "index.html"), "<!doctype html><html><body>ok</body></html>", "utf8");

  try {
    // 1. Cleanup failure reported via shutdown-result (ok: false) + exit 1 -> first and repeated stops must all fail
    const failCleanupScript = writeFakeServerScript(
      tmp,
      "fail-cleanup.cjs",
      `
      process.send({ type: "ready", protocolVersion: 1, pid: process.pid, url: "http://127.0.0.1:41001" });
      process.on("message", (m) => {
        if (m.type === "shutdown") {
          process.send({ type: "shutdown-result", requestId: m.requestId, ok: false, phase: "failed", timedOut: false, error: "simulated cleanup failure" });
          setTimeout(() => process.exit(1), 15);
        }
      });
      `,
    );
    const host1 = new DesktopServiceHost({ isPackaged: false, nodeExecutable: process.execPath, serverRoot: tmp, serverEntry: failCleanupScript, webDistDir: webDist });
    assert.equal((await host1.start()).ok, true);
    const stop1 = await host1.stop({ timeoutMs: 5_000 });
    assert.equal(stop1.ok, false);
    assert.equal(stop1.status, "failed");
    assert.equal(stop1.code, "DESKTOP_SHUTDOWN_FAILED");
    assert.equal(stop1.exitCode, 1);

    // Repeated stop after failure must NOT upgrade to ok=true/status=stopped
    const stop1Repeat = await host1.stop({ timeoutMs: 5_000 });
    assert.equal(stop1Repeat.ok, false);
    assert.equal(stop1Repeat.status, "failed");
    assert.equal(stop1Repeat.code, "DESKTOP_SHUTDOWN_FAILED");
    assert.equal(stop1Repeat.repeated, true);
    assert.equal(stop1Repeat.childPresent, false);
    assert.match(stop1Repeat.message, /simulated cleanup failure/);
    assert.equal(host1.getState().status, "failed");

    // Repeated stop with force=true still preserves failure + forced semantics
    const stop1ForceRepeat = await host1.stop({ timeoutMs: 5_000, force: true });
    assert.equal(stop1ForceRepeat.ok, false);
    assert.equal(stop1ForceRepeat.status, "failed");
    assert.equal(stop1ForceRepeat.forced, true);
    assert.equal(stop1ForceRepeat.terminated, true);
    assert.equal(stop1ForceRepeat.repeated, true);

    // 2. Non-zero exit despite ok shutdown-result -> first and repeated stops must fail
    const nonZeroScript = writeFakeServerScript(
      tmp,
      "nonzero-exit.cjs",
      `
      process.send({ type: "ready", protocolVersion: 1, pid: process.pid, url: "http://127.0.0.1:41002" });
      process.on("message", (m) => {
        if (m.type === "shutdown") {
          process.send({ type: "shutdown-result", requestId: m.requestId, ok: true, phase: "stopped", timedOut: false });
          setTimeout(() => process.exit(2), 15);
        }
      });
      `,
    );
    const host2 = new DesktopServiceHost({ isPackaged: false, nodeExecutable: process.execPath, serverRoot: tmp, serverEntry: nonZeroScript, webDistDir: webDist });
    assert.equal((await host2.start()).ok, true);
    const stop2 = await host2.stop({ timeoutMs: 5_000 });
    assert.equal(stop2.ok, false);
    assert.equal(stop2.code, "DESKTOP_SHUTDOWN_NONZERO_EXIT");
    assert.equal(stop2.exitCode, 2);
    const stop2Repeat = await host2.stop({ timeoutMs: 5_000 });
    assert.equal(stop2Repeat.ok, false);
    assert.equal(stop2Repeat.status, "failed");
    assert.equal(stop2Repeat.code, "DESKTOP_SHUTDOWN_NONZERO_EXIT");
    assert.equal(stop2Repeat.repeated, true);

    // 3. Exit without sending shutdown-result -> first and repeated stops must fail (no evidence)
    const noResultScript = writeFakeServerScript(
      tmp,
      "no-result.cjs",
      `
      process.send({ type: "ready", protocolVersion: 1, pid: process.pid, url: "http://127.0.0.1:41003" });
      process.on("message", (m) => {
        if (m.type === "shutdown") {
          process.exit(0);
        }
      });
      `,
    );
    const host3 = new DesktopServiceHost({ isPackaged: false, nodeExecutable: process.execPath, serverRoot: tmp, serverEntry: noResultScript, webDistDir: webDist });
    assert.equal((await host3.start()).ok, true);
    const stop3 = await host3.stop({ timeoutMs: 5_000 });
    assert.equal(stop3.ok, false);
    assert.equal(stop3.code, "DESKTOP_SHUTDOWN_NO_RESULT");
    const stop3Repeat = await host3.stop({ timeoutMs: 5_000 });
    assert.equal(stop3Repeat.ok, false);
    assert.equal(stop3Repeat.status, "failed");
    assert.equal(stop3Repeat.code, "DESKTOP_SHUTDOWN_NO_RESULT");

    // 4. Hung shutdown -> timeout returns ok=false; forced kill and repeated stop after forced kill still return ok=false
    const hungScript = writeFakeServerScript(
      tmp,
      "hung-shutdown.cjs",
      `
      process.send({ type: "ready", protocolVersion: 1, pid: process.pid, url: "http://127.0.0.1:41004" });
      setInterval(() => {}, 10000);
      `,
    );
    const host4 = new DesktopServiceHost({ isPackaged: false, nodeExecutable: process.execPath, serverRoot: tmp, serverEntry: hungScript, webDistDir: webDist });
    assert.equal((await host4.start()).ok, true);
    const stop4Timeout = await host4.stop({ timeoutMs: 250, force: false });
    assert.equal(stop4Timeout.ok, false);
    assert.equal(stop4Timeout.code, "DESKTOP_EXIT_BLOCKED");
    assert.equal(stop4Timeout.timedOut, true);

    const stop4Force = await host4.stop({ timeoutMs: 250, force: true });
    assert.equal(stop4Force.ok, false);
    assert.equal(stop4Force.forced, true);
    assert.equal(stop4Force.terminated, true);
    assert.equal(stop4Force.code, "DESKTOP_SHUTDOWN_FORCED");

    const stop4RepeatAfterForce = await host4.stop({ timeoutMs: 250 });
    assert.equal(stop4RepeatAfterForce.ok, false);
    assert.equal(stop4RepeatAfterForce.status, "failed");
    assert.equal(stop4RepeatAfterForce.forced, true);
    assert.equal(stop4RepeatAfterForce.code, "DESKTOP_SHUTDOWN_FORCED");
    assert.equal(stop4RepeatAfterForce.repeated, true);

    // 5. Never-started host returns alreadyStopped, and new real start + clean shutdown recovers from prior failure
    const idleHost = new DesktopServiceHost({ isPackaged: false, nodeExecutable: process.execPath, serverRoot: tmp, serverEntry: failCleanupScript, webDistDir: webDist });
    const idleStop = await idleHost.stop({ timeoutMs: 1_000 });
    assert.equal(idleStop.ok, true);
    assert.equal(idleStop.status, "stopped");
    assert.equal(idleStop.alreadyStopped, true);
    assert.equal(idleStop.neverStarted, true);

    const cleanScript = writeFakeServerScript(
      tmp,
      "clean-shutdown.cjs",
      `
      process.send({ type: "ready", protocolVersion: 1, pid: process.pid, url: "http://127.0.0.1:41005" });
      process.on("message", (m) => {
        if (m.type === "shutdown") {
          process.send({ type: "shutdown-result", requestId: m.requestId, ok: true, phase: "stopped", timedOut: false });
          setTimeout(() => process.exit(0), 15);
        }
      });
      `,
    );
    host1.serverEntry = cleanScript;
    assert.equal((await host1.start()).ok, true);
    const cleanStop = await host1.stop({ timeoutMs: 5_000 });
    assert.equal(cleanStop.ok, true);
    assert.equal(cleanStop.status, "stopped");
    assert.equal(cleanStop.exitCode, 0);
    const cleanStopRepeat = await host1.stop({ timeoutMs: 5_000 });
    assert.equal(cleanStopRepeat.ok, true);
    assert.equal(cleanStopRepeat.status, "stopped");
    assert.equal(cleanStopRepeat.alreadyStopped, true);
    assert.equal(cleanStopRepeat.repeated, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("HostLifecycle rejects new mutations during shutdown and is idempotent", async () => {
  const host: WorkspaceHost = { store: null };
  const token = "lifecycle-test-token";
  const running = await startServer(host, { token });
  const lifecycle = new HostLifecycle(host, () => running.close());
  host.hostLifecycle = lifecycle;

  // Trigger shutdown twice concurrently — must share same idempotent cleanup
  const p1 = lifecycle.shutdown({ timeoutMs: 5_000 });
  assert.equal(lifecycle.isStoppingOrStopped(), true);
  const p2 = lifecycle.shutdown({ timeoutMs: 5_000 });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(lifecycle.getState().phase, "stopped");
});

test("desktop appearance allows only three settings, preserves old state and rolls back failed writes", () => {
  const root = makeTempDir("pa-desktop-appearance-");
  const file = path.join(root, STATE_FILENAME);
  const defaults = { theme: "dark", density: "compact", inspectorOpen: true };
  const changed = { theme: "system", density: "comfortable", inspectorOpen: false };
  const legacy = { version: 2, recentProjects: [], drafts: { example: { body: "existing draft" } } };
  try {
    for (const appearance of [undefined, { ...changed, body: "forbidden" }, { ...changed, theme: "invalid" }]) {
      fs.writeFileSync(file, JSON.stringify({ ...legacy, appearance }));
      const store = new DesktopStateStore(root);
      assert.equal(store.getStatus().corrupted, false);
      assert.deepEqual(store.getAppearance(), defaults);
      for (const invalid of [null, [], {}, { ...changed, body: "forbidden" }, { ...changed, theme: "custom" },
        { ...changed, density: ["compact"] }, { ...changed, inspectorOpen: "yes" }]) {
        assert.equal(store.saveAppearance(invalid).code, "DESKTOP_INVALID_INPUT");
      }
      assert.deepEqual(store.getAppearance(), defaults);
      assert.equal(store.saveAppearance(changed).ok, true);
      const persisted = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.deepEqual(persisted.drafts, legacy.drafts);
      assert.deepEqual(persisted.appearance, changed);
      assert.deepEqual(new DesktopStateStore(root).getAppearance(), changed);
    }

    // Replace the target with a directory to force a failed atomic rename.
    const store = new DesktopStateStore(root);
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    assert.equal(store.saveAppearance(defaults).code, "DESKTOP_STATE_WRITE_FAILED");
    assert.deepEqual(store.getAppearance(), changed);
    fs.rmdirSync(file);
    fs.writeFileSync(file, "{damaged");
    assert.equal(new DesktopStateStore(root).saveAppearance(changed).code, "DESKTOP_STATE_CORRUPT");
    assert.equal(fs.readFileSync(file, "utf8"), "{damaged");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Desktop conversation pins and visible counts use the current binding and viewer without modifying other state", () => {
  const { validateMarksScope } = require("../../apps/desktop/main.cjs");
  const tmp = makeTempDir("pa-conversation-marks-");
  const root = path.join(tmp, "project");
  fs.mkdirSync(root);
  try {
    const store = new DesktopStateStore(tmp);
    const binding = { ok: true, bound: true, root, projectId: "same", workspaceMode: "read-write" };
    const scope = { workspaceRoot: root, projectId: "same", viewer: "owner" };
    const marks = { pins: ["default"], seen: [["default", 23], ["other", 1]] };
    const valid = validateMarksScope({ ...scope, marks }, binding);
    assert.ok(valid.ok);
    assert.equal(validateMarksScope({ ...scope, text: "private" }, binding).ok, false);
    assert.equal(validateMarksScope(scope, { ...binding, readOnly: true }).code, "DESKTOP_READ_ONLY");
    assert.equal(validateMarksScope(scope, { ...binding, projectId: "other" }).code, "DESKTOP_WORKSPACE_MISMATCH");
    assert.equal(validateMarksScope(scope, { ...binding, root: tmp }).code, "DESKTOP_WORKSPACE_MISMATCH");
    assert.ok(store.recordRecentProject({ path: root, projectId: "same", conversationId: "other" }).ok);
    assert.ok(store.writeDraft({ ...scope, expectedRevision: 0, body: "draft" }).ok);
    assert.ok(store.conversationMarks(valid).ok);
    for (const invalid of [{ ...marks, body: "private" }, { pins: ["hidden"], seen: [["other", 1]] },
      { pins: [], seen: [["default", -1]] }, { pins: [], seen: [["default", 1, "private"]] }]) {
      assert.equal(store.conversationMarks({ ...scope, marks: invalid }).ok, false);
    }
    const reopened = new DesktopStateStore(tmp);
    assert.deepEqual(reopened.conversationMarks(scope).marks, marks);
    assert.equal(reopened.readNavigation(binding).conversationId, "other");
    assert.equal(reopened.readDraft(scope).data.body, "draft");
    for (const extra of [{ workspaceRoot: tmp }, { projectId: "other" }, { viewer: "another" }]) {
      assert.deepEqual(reopened.conversationMarks({ ...scope, ...extra }).marks, { seen: [], pins: [] });
    }
    reopened.persistAtomic = () => ({ ok: false });
    assert.equal(reopened.conversationMarks({ ...scope, marks: { seen: [], pins: [] } }).ok, false);
    assert.deepEqual(reopened.conversationMarks(scope).marks, marks);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("Desktop away history is owner-only, separate from conversation marks and durable across restarts", () => {
  const { validateAwayScope, validateMarksScope } = require("../../apps/desktop/main.cjs");
  const tmp = makeTempDir("pa-away-");
  const root = path.join(tmp, "project");
  fs.mkdirSync(root);
  try {
    const store = new DesktopStateStore(tmp);
    const binding = { ok: true, bound: true, root, projectId: "one", workspaceMode: "read-write" };
    const scope = { workspaceRoot: root, projectId: "one", viewer: "owner" };
    const marks = { pins: ["default"], seen: [["default", 3]] };
    const summary = { seen: [["task:t", "round:old:active"], ["task:d", "direct:quick:review"]], pending: ["task:d"] };
    const request = { ...scope, summary };
    const valid = validateAwayScope(request, binding);
    assert.ok(valid.ok);
    assert.equal(validateMarksScope(request, binding).ok, false);
    for (const fields of [{ viewer: "member" }, { marks }, { conversationId: "other" }, { title: "secret" }]) {
      assert.equal(validateAwayScope({ ...request, ...fields }, binding).ok, false);
    }
    for (const fields of [{ readOnly: true }, { workspaceMode: "restored-read-only" }, { bound: false },
      { projectId: "two" }, { root: tmp }, { ok: false }]) {
      assert.equal(validateAwayScope(request, { ...binding, ...fields }).ok, false);
    }
    assert.ok(store.conversationMarks({ ...scope, marks }).ok);
    // A legacy v2 file has no away property. An explicit empty baseline is different.
    assert.deepEqual(new DesktopStateStore(tmp).awaySummary(scope), { ok: true });
    assert.ok(store.awaySummary({ ...scope, summary: { seen: [], pending: [] } }).ok);
    assert.deepEqual(new DesktopStateStore(tmp).awaySummary(scope).summary, { seen: [], pending: [] });
    assert.ok(store.awaySummary(valid).ok);
    const reopened = new DesktopStateStore(tmp);
    assert.deepEqual(reopened.awaySummary(scope).summary, summary);
    assert.deepEqual(reopened.conversationMarks(scope).marks, marks);
    assert.equal(reopened.awaySummary({ ...scope, viewer: "member" }).ok, false);
    assert.equal(reopened.awaySummary({ ...request, viewer: "member" }).ok, false);
    assert.equal(reopened.awaySummary({ ...scope, workspaceRoot: tmp }).summary, undefined);
    assert.equal(reopened.awaySummary({ ...scope, projectId: "two" }).summary, undefined);
    const validEntries = Array.from({ length: 1024 }, (_, n) => ["task:t" + n, "round:r" + n + ":review"]);
    const atLimit = { seen: validEntries, pending: validEntries.map(pair => pair[0]) };
    assert.ok(reopened.awaySummary({ ...scope, projectId: "two", summary: atLimit }).ok);
    for (const invalid of [null, { ...summary, title: "private" }, { ...summary, pending: ["task:deleted"] },
      { ...summary, pending: ["task:d", "task:d"] }, { ...summary, seen: [...summary.seen, ...summary.seen] },
      { seen: [["task:t", "round:q:unknown", "private"]], pending: [] },
      { seen: [["task:../private.txt", "round:q:review"]], pending: [] },
      { seen: [["task:d", "round:q:secret"]], pending: [] }, { seen: [["task:d", "job:q:applied"]], pending: [] },
      { seen: [["task:d", "round:../private.txt:active"]], pending: [] },
      { seen: [...validEntries, ["task:extra", "round:q:review"]], pending: [] }]) {
      assert.equal(reopened.awaySummary({ ...scope, summary: invalid }).ok, false);
    }
    const saved = JSON.parse(fs.readFileSync(path.join(tmp, STATE_FILENAME), "utf8"));
    assert.ok(Object.keys(saved.away).every(key => /^[a-f0-9]{64}$/.test(key)));
    assert.doesNotMatch(JSON.stringify(saved.away), /private|secret|project|default/);
    reopened.persistAtomic = () => ({ ok: false });
    assert.equal(reopened.awaySummary({ ...scope, summary: { seen: [], pending: [] } }).ok, false);
    assert.deepEqual(reopened.awaySummary(scope).summary, summary);
    assert.deepEqual(new DesktopStateStore(tmp).awaySummary(scope).summary, summary);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("Desktop navigation persists only the matching project selection and owner draft identifiers", () => {
  const tmp = makeTempDir("pa-navigation-");
  const root = path.join(tmp, "project");
  fs.mkdirSync(root);
  try {
    const store = new DesktopStateStore(tmp);
    const scope = { root, projectId: "id" };
    const recent = { path: root, projectId: "id" };
    assert.ok(store.recordRecentProject({ ...recent, conversationId: "chosen" }).ok);
    assert.ok(store.recordRecentProject(recent).ok);
    const draft = { workspaceRoot: root, projectId: "id", viewer: "owner", expectedRevision: 0, body: "private" };
    assert.ok(store.writeDraft(draft).ok);
    assert.ok(store.writeDraft({ ...draft, viewer: "member", conversationId: "other" }).ok);
    assert.ok(store.writeDraft({ ...draft, conversationId: "empty", body: "" }).ok);
    assert.ok(store.writeDraft({ ...draft, conversationId: "attachment", body: "", hadAttachments: true }).ok);
    const persisted = new DesktopStateStore(tmp);
    const expected = { ...scope, ok: true, conversationId: "chosen", draftIds: ["default", "attachment"] };
    assert.deepEqual(persisted.readNavigation(scope), expected);
    assert.ok(!("conversationId" in persisted.listRecentProjects().data[0]));
    for (const other of [{ ...scope, root: tmp }, { ...scope, projectId: "new-id" }]) {
      assert.deepEqual(persisted.readNavigation(other), { ...other, ok: true, conversationId: undefined, draftIds: [] });
    }
    persisted.persistAtomic = () => ({ ok: false });
    assert.equal(persisted.recordRecentProject({ ...recent, conversationId: "lost" }).ok, false);
    assert.deepEqual(persisted.readNavigation(scope), expected);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("removing a recent project checks its saved identity without clearing local drafts, marks or files", () => {
  const tmp = makeTempDir("pa-remove-recent-");
  try {
    const root = path.join(tmp, "中文目录");
    fs.mkdirSync(root);
    const file = path.join(root, "source.txt");
    fs.writeFileSync(file, "unchanged");
    const store = new DesktopStateStore(tmp);
    const old = { path: root, projectId: "old" };
    const current = { path: root, projectId: "current" };
    const scope = { workspaceRoot: root, projectId: current.projectId, viewer: "owner" };
    assert.ok(store.recordRecentProject(old).ok);
    assert.ok(store.recordRecentProject(current).ok);
    assert.equal(store.removeRecentProject(old).ok, false);
    assert.equal(store.removeRecentProject({ path: root, projectId: null }).ok, false);
    assert.equal(store.listRecentProjects().data[0].projectId, current.projectId);
    assert.ok(store.writeDraft({ ...scope, expectedRevision: 0, body: "private" }).ok);
    const marks = { pins: ["default"], seen: [["default", 1]] };
    assert.ok(store.conversationMarks({ ...scope, marks }).ok);
    assert.ok(store.removeRecentProject(current).ok);
    const reopened = new DesktopStateStore(tmp);
    assert.equal(reopened.listRecentProjects().data.length, 0);
    assert.deepEqual(reopened.conversationMarks(scope).marks, marks);
    assert.deepEqual(reopened.readNavigation({ root, projectId: current.projectId }).draftIds, ["default"]);
    assert.equal(fs.readFileSync(file, "utf8"), "unchanged");
    assert.ok(reopened.recordRecentProject({ path: root }).ok);
    assert.ok(reopened.removeRecentProject({ path: root, projectId: null }).ok);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test("DESK-F02: DesktopStateStore binds drafts to canonical workspaceRoot, rejects invalid expectedRevision, and preserves legacy v1 & corrupt files", () => {
  const tmp = makeTempDir("pa-desktop-state-");
  const rootA = path.join(tmp, "WorkspaceA");
  const rootB = path.join(tmp, "WorkspaceB");
  fs.mkdirSync(rootA, { recursive: true });
  fs.mkdirSync(rootB, { recursive: true });

  try {
    // Delimiter collision immunity
    assert.notEqual(
      makeDraftKey(rootA, "proj::owner", "x"),
      makeDraftKey(rootA, "proj", "owner::x"),
    );

    const store = new DesktopStateStore(tmp);

    // Missing / invalid expectedRevision rejected before write
    for (const badRev of [undefined, null, -1, 1.5, "0", Number.NaN]) {
      const bad = store.writeDraft({
        workspaceRoot: rootA,
        projectId: "proj-same",
        viewer: "owner",
        expectedRevision: badRev,
        body: "bad rev",
        selectedRoleIds: [],
        hadAttachments: false,
      });
      assert.equal(bad.ok, false);
      assert.equal(bad.code, "DESKTOP_INVALID_INPUT");
    }

    // Valid initial write with expectedRevision = 0
    const w1 = store.writeDraft({
      workspaceRoot: rootA,
      projectId: "proj-same",
      viewer: "owner",
      expectedRevision: 0,
      body: "draft A",
      selectedRoleIds: ["r1"],
      hadAttachments: true,
      attachmentDescriptions: [{ name: "spec.md", size: 120 }],
    });
    assert.equal(w1.ok, true);
    assert.equal(w1.data.revision, 1);

    // Same projectId in different workspaceRoot is strictly isolated
    const readOtherDir = store.readDraft({ workspaceRoot: rootB, projectId: "proj-same", viewer: "owner" });
    assert.equal(readOtherDir.ok, true);
    assert.equal(readOtherDir.data.body, "");
    assert.equal(readOtherDir.data.revision, 0);

    // Windows path case/separator equivalence resolves to the exact same draft entry
    const altRootA = `${rootA.toLowerCase().replaceAll("\\", "/")}/`;
    const readEquiv = store.readDraft({ workspaceRoot: altRootA, projectId: "proj-same", viewer: "owner" });
    assert.equal(readEquiv.ok, true);
    assert.equal(readEquiv.data.body, "draft A");
    assert.equal(readEquiv.data.revision, 1);

    // Stale revision rejected
    const stale = store.writeDraft({
      workspaceRoot: rootA,
      projectId: "proj-same",
      viewer: "owner",
      expectedRevision: 0,
      body: "stale overwrite",
      selectedRoleIds: [],
      hadAttachments: false,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "DESKTOP_STATE_CONFLICT");

    // Reopen from disk preserves draft and attachment description
    const reopened = new DesktopStateStore(tmp);
    const readA = reopened.readDraft({ workspaceRoot: rootA, projectId: "proj-same", viewer: "owner" });
    assert.equal(readA.ok, true);
    assert.equal(readA.data.body, "draft A");
    assert.equal(readA.data.hadAttachments, true);
    assert.equal(readA.data.attachmentDescriptions[0].name, "spec.md");

    // Legacy desktop-state.v1.json is preserved untouched and unbound drafts are never guessed
    const legacyDir = makeTempDir("pa-desktop-legacy-");
    try {
      const legacyFile = path.join(legacyDir, LEGACY_STATE_FILENAME);
      const legacyRaw = JSON.stringify(
        {
          version: 1,
          recentProjects: [],
          windowBounds: { width: 1440, height: 900 },
          drafts: {
            "proj-same::owner": {
              projectId: "proj-same",
              viewer: "owner",
              revision: 2,
              body: "legacy unbound draft",
              selectedRoleIds: [],
              hadAttachments: false,
              attachmentDescriptions: [],
            },
          },
        },
        null,
        2,
      );
      fs.writeFileSync(legacyFile, legacyRaw, "utf8");
      const migratedStore = new DesktopStateStore(legacyDir);
      assert.equal(migratedStore.getStatus().corrupted, false);
      assert.equal(migratedStore.getStatus().legacyUnboundDraftCount, 1);
      assert.ok(migratedStore.getStatus().legacyRecoveryNotice);

      const legacyRead = migratedStore.readDraft({ workspaceRoot: rootA, projectId: "proj-same", viewer: "owner" });
      assert.equal(legacyRead.ok, true);
      assert.equal(legacyRead.data.body, "");
      assert.ok(legacyRead.legacyRecoveryNotice);

      // New write goes to v2; legacy v1 bytes remain identical
      const newWrite = migratedStore.writeDraft({
        workspaceRoot: rootA,
        projectId: "proj-same",
        viewer: "owner",
        expectedRevision: 0,
        body: "new v2 draft",
        selectedRoleIds: [],
        hadAttachments: false,
      });
      assert.equal(newWrite.ok, true);
      assert.equal(fs.readFileSync(legacyFile, "utf8"), legacyRaw);
    } finally {
      fs.rmSync(legacyDir, { recursive: true, force: true });
    }

    // Corrupt file is preserved on disk and never overwritten
    const stateFile = path.join(tmp, STATE_FILENAME);
    const corruptRaw = "{corrupt-json-sentinel";
    fs.writeFileSync(stateFile, corruptRaw, "utf8");

    const corruptStore = new DesktopStateStore(tmp);
    assert.equal(corruptStore.getStatus().corrupted, true);
    const writeBlocked = corruptStore.writeDraft({
      workspaceRoot: rootA,
      projectId: "proj-same",
      viewer: "owner",
      expectedRevision: 0,
      body: "should not overwrite",
      selectedRoleIds: [],
      hadAttachments: false,
    });
    assert.equal(writeBlocked.ok, false);
    assert.equal(writeBlocked.code, "DESKTOP_STATE_CORRUPT");
    assert.equal(fs.readFileSync(stateFile, "utf8"), corruptRaw);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
