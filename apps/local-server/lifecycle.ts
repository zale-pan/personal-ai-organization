import type { WorkspaceHost } from "./http.ts";

export type HostLifecyclePhase = "running" | "stopping" | "stopped" | "failed";

export interface HostActivitySummary {
  busy: boolean;
  reasons: string[];
  watching?: true;
  unknown?: true;
}

export interface HostShutdownResult {
  ok: boolean;
  phase: HostLifecyclePhase;
  timedOut: boolean;
  error?: string;
}

export interface HostLifecycleOptions {
  defaultTimeoutMs?: number;
}

export class HostLifecycle {
  private readonly host: WorkspaceHost;
  private readonly closeHttp: () => Promise<void>;
  private readonly defaultTimeoutMs: number;
  private phase: HostLifecyclePhase = "running";
  private lastError: string | null = null;
  private shutdownPromise: Promise<HostShutdownResult> | null = null;

  constructor(host: WorkspaceHost, closeHttp: () => Promise<void>, options: HostLifecycleOptions = {}) {
    this.host = host;
    this.closeHttp = closeHttp;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 10_000;
  }

  getState(): { phase: HostLifecyclePhase; error: string | null; activity: HostActivitySummary } {
    return {
      phase: this.phase,
      error: this.lastError,
      activity: this.getActivity(),
    };
  }

  isStoppingOrStopped(): boolean {
    return this.phase !== "running";
  }

  getActivity(): HostActivitySummary {
    const reasons: string[] = [];
    let unknown = false;
    if (this.host.delegations?.busy) reasons.push("active_delegation");
    const store = this.host.store;
    if (store) {
      try {
        const jobs = this.host.queue?.list() ?? [];
        const activeJobs = jobs.filter((job) => job.state === "starting" || job.state === "running");
        if (activeJobs.length > 0) {
          reasons.push(`active_queue_jobs:${activeJobs.length}`);
        }
      } catch {
        if (this.phase === "running") { unknown = true; reasons.push("无法读取队列状态"); }
      }
      try {
        const runs = this.host.runs?.list() ?? [];
        const activeRuns = runs.filter((run) => run.state === "created" || run.state === "running");
        if (activeRuns.length > 0) {
          reasons.push(`active_runs:${activeRuns.length}`);
        }
      } catch {
        if (this.phase === "running") { unknown = true; reasons.push("无法读取执行状态"); }
      }
    }
    return {
      busy: reasons.length > 0, reasons,
      ...(this.phase === "running" && this.host.delegations?.watch?.watching ? { watching: true } : {}),
      ...(unknown ? { unknown: true } : {}),
    };
  }

  shutdown(options: { timeoutMs?: number; cancelActive?: boolean } = {}): Promise<HostShutdownResult> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    const timeoutMs = typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : this.defaultTimeoutMs;

    this.phase = "stopping";
    this.lastError = null;

    const runCleanup = async (): Promise<HostShutdownResult> => {
      const errors: string[] = [];
      const runStep = async (label: string, fn: () => unknown | Promise<unknown>) => {
        try {
          await fn();
        } catch (err) {
          errors.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
        }
      };

      await runStep("delegations", () => this.host.delegations?.close());
      await runStep("developmentLoop", async () => {
        await this.host.developmentLoop?.close();
        this.host.developmentLoop = undefined;
      });
      await runStep("orchestrator", async () => {
        await this.host.orchestrator?.close();
        this.host.orchestrator = undefined;
      });
      await runStep("queue", async () => {
        await this.host.queue?.close();
      });
      await runStep("codex", async () => {
        await this.host.codex?.close();
      });
      await runStep("agy", () => this.host.agy?.close());
      await runStep("dsh", () => this.host.dsh?.close());
      await runStep("openAiApi", () => this.host.openAiApi?.close());
      await runStep("deepSeekApi", () => this.host.deepSeekApi?.close());
      await runStep("runner", async () => {
        await this.host.runner?.close();
      });
      await runStep("http", async () => {
        await this.closeHttp();
      });
      await runStep("store", () => {
        this.host.store?.close();
      });

      if (errors.length > 0) {
        this.phase = "failed";
        this.lastError = errors.join("; ");
        return { ok: false, phase: this.phase, timedOut: false, error: this.lastError };
      }
      this.phase = "stopped";
      return { ok: true, phase: this.phase, timedOut: false };
    };

    const timeoutPromise = new Promise<HostShutdownResult>((resolveTimeout) => {
      const timer = setTimeout(() => {
        if (this.phase === "stopping") {
          this.phase = "failed";
          this.lastError = `shutdown timed out after ${timeoutMs}ms`;
          resolveTimeout({
            ok: false,
            phase: this.phase,
            timedOut: true,
            error: this.lastError,
          });
        }
      }, timeoutMs);
      timer.unref?.();
    });

    this.shutdownPromise = Promise.race([runCleanup(), timeoutPromise]);
    return this.shutdownPromise;
  }
}
