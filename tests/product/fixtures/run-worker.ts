import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { killProcessTree, type Backend } from "../../../packages/execution/backend.ts";
import { RunQueue } from "../../../packages/execution/run-queue.ts";
import { WorkspaceStore } from "../../../packages/workspace/project-store.ts";

const mode = process.argv[2] ?? "sleep";

if (mode === "leaf") {
  const marker = process.argv[3];
  if (marker) {
    writeFileSync(marker, JSON.stringify({ pid: process.pid }));
  }
  setInterval(() => undefined, 10_000);
} else if (
  mode === "tree" ||
  mode === "detached-tree" ||
  mode === "detached-deep-tree" ||
  mode === "detached-late-tree" ||
  mode === "detached-pre-pin-tree"
) {
  const marker = process.argv[3];
  const childArgs =
    mode === "detached-deep-tree"
      ? [import.meta.filename, "detached-tree", `${marker}.middle`]
      : mode === "detached-late-tree"
        ? [import.meta.filename, "late-middle", marker]
        : mode === "detached-pre-pin-tree"
          ? [import.meta.filename, "pre-pin-middle", marker]
          : [import.meta.filename, "leaf", `${marker}.leaf`];
  const detached = mode !== "tree";
  const leaf = spawn(process.execPath, childArgs, {
    stdio: "ignore",
    detached,
    windowsHide: true,
  });
  if (detached) {
    leaf.unref();
  }
  if (marker) {
    writeFileSync(marker, JSON.stringify({ pid: process.pid, childPid: leaf.pid }));
  }
  setInterval(() => undefined, 10_000);
} else if (mode === "pre-pin-middle") {
  const marker = process.argv[3];
  const leaf = spawn(process.execPath, [import.meta.filename, "leaf", `${marker}.leaf`], {
    stdio: "ignore",
    detached: true,
    windowsHide: true,
  });
  leaf.unref();
  if (marker) {
    writeFileSync(`${marker}.middle`, JSON.stringify({ pid: process.pid, childPid: leaf.pid }));
  }
  // Exit immediately after spawning detached leaf, before backend.start() returns root handle.
  process.exit(0);
} else if (mode === "late-middle") {
  const marker = process.argv[3];
  if (marker) {
    writeFileSync(`${marker}.middle`, JSON.stringify({ pid: process.pid }));
  }
  let spawned = false;
  setInterval(() => {
    if (!spawned && marker && existsSync(`${marker}.trigger`)) {
      spawned = true;
      const branch = spawn(process.execPath, [import.meta.filename, "detached-tree", `${marker}.late`], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
      branch.unref();
    }
  }, 20);
} else if (mode === "crash") {
  const rootDir = process.argv[3];
  const stageTarget = process.argv[4];
  const marker = process.argv[5];
  const store = WorkspaceStore.open(rootDir);
  const queue = new RunQueue(store, {
    onStage(stage, job) {
      if (stage === stageTarget) {
        if (marker) {
          writeFileSync(marker, JSON.stringify({ stage, job }));
        }
        process.exit(73);
      }
    },
  });
  await queue.startNext();
  await new Promise((r) => setTimeout(r, 1500));
  await queue.close();
  store.close();
} else if (
  mode === "crash-tree" ||
  mode === "crash-deep-tree" ||
  mode === "crash-late-tree" ||
  mode === "crash-pre-pin-tree"
) {
  const rootDir = process.argv[3];
  const stageTarget = process.argv[4];
  const marker = process.argv[5];
  const workerMarker = process.argv[6];
  const spawnMode =
    mode === "crash-deep-tree"
      ? "detached-deep-tree"
      : mode === "crash-late-tree"
        ? "detached-late-tree"
        : mode === "crash-pre-pin-tree"
          ? "detached-pre-pin-tree"
          : "detached-tree";
  const leafMarker =
    mode === "crash-deep-tree"
      ? `${workerMarker}.middle.leaf`
      : mode === "crash-late-tree"
        ? `${workerMarker}.middle`
        : `${workerMarker}.leaf`;
  const store = WorkspaceStore.open(rootDir);
  const treeBackend: Backend = {
    id: "crash-tree-proc",
    version: "1",
    async start() {
      const child = spawn(process.execPath, [import.meta.filename, spawnMode, workerMarker], {
        cwd: rootDir,
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
      child.unref();
      if (mode === "crash-pre-pin-tree" && workerMarker) {
        const deadline = Date.now() + 8000;
        while (Date.now() < deadline) {
          if (existsSync(`${workerMarker}.middle`) && existsSync(`${workerMarker}.leaf`)) {
            try {
              const mid = JSON.parse(readFileSync(`${workerMarker}.middle`, "utf8")) as { pid: number };
              process.kill(mid.pid, 0);
            } catch {
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      const finished = new Promise<never>(() => undefined);
      return {
        sessionId: "detached-tree-session",
        pid: child.pid,
        finished,
        async cancel() {
          const confirmed = await killProcessTree(child.pid);
          return { confirmed };
        },
        async probe() {
          return { running: true, identityConfirmed: true };
        },
      };
    },
  };
  const queue = new RunQueue(store, {
    backends: [treeBackend],
    async onStage(stage, job) {
      if (stage === stageTarget) {
        if (stageTarget === "after_spawn" && workerMarker) {
          const deadline = Date.now() + 8000;
          while ((!existsSync(workerMarker) || !existsSync(leafMarker)) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
        }
        if (marker) {
          writeFileSync(marker, JSON.stringify({ stage, job }));
        }
        process.exit(73);
      }
    },
  });
  await queue.startNext();
  await new Promise((r) => setTimeout(r, 1500));
  await queue.close();
  store.close();
} else {
  const marker = process.argv[3];
  if (marker) {
    writeFileSync(marker, JSON.stringify({ pid: process.pid }));
  }
  setInterval(() => undefined, 10_000);
}
