import { useRef, useState } from "react";
import { formatDiscussionError } from "../../discussion-status.ts";
import type { BackendCapabilityItem, Role } from "../GroupSettings.tsx";
import { connectionLabel, connectionStatus, providerName } from "./providerStatus.ts";

interface MemberFormProps {
  role?: Role;
  capabilities: BackendCapabilityItem[];
  onSave: (config: {
    name: string;
    kind: string;
    backend: string;
    provider: string | null;
    model: string | null;
    effort: string | null;
  }) => Promise<void>;
  onSaved: () => void;
  onFailure?: () => void;
  onCancel?: () => void;
  onConnections: () => void;
}

export function MemberForm({ role, capabilities, onSave, onSaved, onFailure, onCancel, onConnections }: MemberFormProps) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState("implementation");
  const [backend, setBackend] = useState(role?.backend ?? role?.agentConfig ?? "none");
  const [model, setModel] = useState(role?.model ?? "");
  const [effort, setEffort] = useState(role?.effort ?? "");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState("");
  const savingRef = useRef(false);
  const label = (key: string) => role ? "edit-role-" + key + "-" + role.id : "role-" + key;

  const capability = capabilities.find(c => c.id === backend);
  const provider = capability?.providers[0];
  const models = provider?.models.filter(m => m.verified) ?? [];
  const chosen = model ? models.find(m => m.id === model) : models[0];
  const disconnected = backend === "none";
  const efforts = chosen?.efforts ?? [];
  const activeEffort = effort || (efforts.length ? chosen?.defaultEffort || efforts[0] : "");
  const invalidEffort = Boolean(activeEffort && !efforts.includes(activeEffort));
  const invalidService = !disconnected && !capability?.available;
  const missingModel = !disconnected && capability?.available && !chosen;
  const disableSave = saving || (!role && !name.trim()) || invalidService || missingModel || invalidEffort;
  const serviceStatus = connectionStatus(capability);
  const warnService = !disconnected && serviceStatus !== "ready";

  async function submit() {
    if (disableSave || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setFailure("");
    try {
      await onSave({
        name: name.trim(), kind, backend,
        provider: provider?.id ?? null,
        model: chosen?.id ?? null,
        effort: activeEffort || null,
      });
      setName("");
      onSaved();
    } catch (error) {
      onFailure?.();
      setFailure(error instanceof Error ? formatDiscussionError(error.message) : "保存失败，请重试。");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <form className="member-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <fieldset disabled={saving}>
        {!role && (
          <div className="member-fields member-identity">
            <label className="field-label">
              <span>成员名称</span>
              <input className="ctrl" aria-label="role-name" value={name} onChange={e => setName(e.target.value)} placeholder="例如 小舟" />
            </label>
            <label className="field-label">
              <span>职责</span>
              <select className="ctrl" aria-label="role-kind" value={kind} onChange={e => setKind(e.target.value)}>
                <option value="implementation">实施</option>
                <option value="review">审核</option>
                <option value="discussion">讨论</option>
              </select>
            </label>
          </div>
        )}
        <div className="member-fields">
          <label className="field-label">
            <span>模型服务</span>
            <select
              className="ctrl"
              aria-label={label("agent")}
              value={backend}
              onChange={e => {
                const next = e.target.value;
                setBackend(next);
                setModel(capabilities.find(c => c.id === next)?.providers[0]?.models.find(m => m.verified)?.id ?? "");
                setEffort("");
                setFailure("");
              }}
            >
              <option value="none">暂不连接</option>
              {!disconnected && !capability && <option value={backend} disabled>{backend}（未检测）</option>}
              {capabilities.map(cap => {
                const status = connectionStatus(cap);
                return (
                  <option key={cap.id} value={cap.id} disabled={!cap.available}>
                    {providerName(cap)}{status === "ready" ? "" : "（" + connectionLabel(status) + "）"}
                  </option>
                );
              })}
            </select>
          </label>
          {!disconnected && (models.length > 0 || model) && (
            <label className="field-label">
              <span>模型</span>
              <select className="ctrl" aria-label={label("model")} value={model || chosen?.id || ""}
                onChange={e => { setModel(e.target.value); setEffort(""); setFailure(""); }}>
                {model && !chosen && <option value={model} disabled>{model}（不可用）</option>}
                {models.map(m => <option key={m.id} value={m.id}>{m.id}</option>)}
              </select>
            </label>
          )}
          {(efforts.length > 0 || invalidEffort) && (
            <label className="field-label">
              <span>推理强度</span>
              <select className="ctrl" aria-label={label("effort")} value={activeEffort} onChange={e => setEffort(e.target.value)}>
                {invalidEffort && <option disabled value={activeEffort}>{activeEffort}（不可用）</option>}
                {efforts.length === 0 && <option value="">默认</option>}
                {efforts.map(e => <option key={e} value={e}>{e}</option>)}
              </select>
            </label>
          )}
        </div>
      </fieldset>
      {failure && <div role="alert" className="member-failure">{failure}</div>}
      <div className="row-between member-footer">
        <div className="member-service-hint">
          {invalidService ? "当前服务不可用，请检查连接。" :
            missingModel ? "当前模型不可用，请重新选择。" :
            invalidEffort ? "请重新选择推理强度。" :
            warnService ? connectionLabel(serviceStatus) + "，可能无法回复。" :
            disconnected ? "未连接时，成员无法回复。" : null}
          <button type="button" className="btn btn-ghost" onClick={onConnections}>管理模型连接</button>
        </div>
        <div className="btn-row">
          {onCancel && <button type="button" className="btn btn-soft" disabled={saving} onClick={onCancel}>取消</button>}
          <button className="btn btn-primary" type="submit" disabled={disableSave} aria-label={role ? "save-role-" + role.id : undefined}>
            {saving ? "保存中…" : role ? "保存配置" : "添加成员"}
          </button>
        </div>
      </div>
    </form>
  );
}
