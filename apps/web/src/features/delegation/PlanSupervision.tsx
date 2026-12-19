import { useRef, useState } from "react";
import type { DelegationProvider } from "../../../../../packages/contracts/delegation.ts";
import type { WatchState } from "../../../../../packages/contracts/watch.ts";
import type { WorkspaceBinding } from "../../types.ts";
import type { PlanSummary } from "../../components/PlanCard.tsx";
import type { Api } from "./assistant.ts";
import { watchLabel } from "./WatchCard.tsx";
import { assistantTarget, availableChoice, modelLabel } from "./assistantProviders.ts";

export type PlanSession = {
  binding: WorkspaceBinding;
  api: Api;
  providers: DelegationProvider[];
  watch?: WatchState;
  disabled: boolean;
  refresh: () => Promise<void>;
  accept: (watch: WatchState) => void;
  open: (id: string) => void;
};

export function samePlan(watch: WatchState | undefined, plan: PlanSummary) {
  return watch?.plan?.planId === plan.planId && watch.taskId === plan.taskId &&
    watch.plan.version === plan.version && watch.plan.fingerprint === plan.fingerprint;
}

export function PlanSupervision({ plan, session, busy, onSettings, setPending }: {
  plan: PlanSummary; session: PlanSession; busy: boolean; onSettings?: (node: HTMLElement) => void;
  setPending: (value: boolean) => void;
}) {
  const { api, binding, providers, watch, open, accept, refresh } = session;
  const active = watch && !["stopped", "done"].includes(watch.status) ? watch : undefined;
  const current = active && samePlan(active, plan) ? active : undefined;
  const available = providers.filter(p => p.available);
  const [expanded, setExpanded] = useState(false);
  // Pin a displayed choice until the owner explicitly selects another one.
  // A disappearing model must never shift consent to a newly available one.
  const [chosen, setChosen] = useState<DelegationProvider>();
  const selected = availableChoice(available, chosen);
  const [error, setError] = useState("");
  const attempt = useRef<{ key: string; requestId: string } | null>(null);
  const inFlight = useRef(false);
  const disabled = busy || session.disabled;
  async function submit() {
    if (disabled || inFlight.current) return;
    const scope = { workspaceBinding:binding, viewerRoleId:"owner" };
    const body = current?.status === "watching"
      ? { ...scope, id:current.id, expectedRevision:current.revision }
      : !active && selected ? { ...scope, ...assistantTarget(selected),
        planId:plan.planId, version:plan.version, fingerprint:plan.fingerprint } : undefined;
    if (!body) return;
    const key = JSON.stringify(body);
    const requestId = attempt.current?.key === key ? attempt.current.requestId : crypto.randomUUID();
    inFlight.current = true;
    setPending(true);
    setError("");
    try {
      const args = { ...body, requestId };
      const result = current
        ? await api.postJson<WatchState>("/api/delegations/watch/pause", args)
        : (await api.postJson<{watch: WatchState}>("/api/delegations/watch/plan", args)).watch;
      if (!samePlan(result, plan) || (current && result.id !== current.id)) throw new Error();
      accept(result);
      setExpanded(false);
      attempt.current = null;
    } catch (reason) {
      const status = (reason as {status?:number})?.status;
      attempt.current = !status || status >= 500 ? { key, requestId } : null;
      setError(status === 409 && reason instanceof Error ? reason.message :
        "未收到确认。请核对助手里的跟进状态再试。");
      await refresh();
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return <section className="plan-supervision" aria-label="方案托管">
    {active ? <div className="plan-watch-line">
      <span>{current ? "助手" + watchLabel[active.status] : "项目已有跟进"}</span>
      <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => open(active.id)}>查看动态</button>
      {current?.status === "watching" && <button type="button" className="btn btn-soft"
        disabled={disabled} onClick={() => void submit()}>暂停并接手</button>}
    </div> : expanded ? <>
      <p>只跟进第 {plan.version} 版。独立审核通过后，助手可代你批准并安排实施和验收。最后由你采纳。</p>
      <div className="plan-watch-line">
        {!available.length ? <button type="button" className="btn btn-soft" data-settings-section="connections"
          disabled={busy} onClick={e => onSettings?.(e.currentTarget)}>配置助手模型</button> :
          available.length === 1 && selected && selected.backendId !== "codex-cli" ? <strong>{modelLabel(selected)}</strong> :
          <select aria-label="托管模型" className="ctrl" disabled={disabled} value={selected?.backendId ?? ""}
            onChange={e => {setChosen(available.find(p => p.backendId === e.target.value));setError("");}}>
            <option value="">选择托管模型</option>
            {available.map(p => <option key={p.backendId} value={p.backendId}>{modelLabel(p)}</option>)}
          </select>}
        <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => {
          setExpanded(false);setError("");
        }}>取消</button>
        {!!available.length && <button type="button" className="btn btn-primary"
          disabled={disabled || !selected} onClick={() => void submit()}>开始托管</button>}
      </div>
    </> : <button type="button" className="btn btn-soft" disabled={disabled}
      onClick={() => {setChosen(available.length === 1 && available[0].backendId !== "codex-cli" ? available[0] : undefined);setExpanded(true);}}>
      托管这份方案
    </button>}
    {error && <p className="at-warning" role="alert">{error}</p>}
  </section>;
}
