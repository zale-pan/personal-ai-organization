import { useCallback, useEffect, useState } from "react";
import {
  createRemotePairLink,
  disableTailscaleRemote,
  enableTailscaleRemote,
  fetchSupervisorState,
  fetchTailscaleRemote,
  revokeRemoteDevices,
  saveSupervisorConfig,
  sendSupervisorTestNotify,
  type PairingTicket,
  type RemoteTailscaleState,
  type SupervisorAiBackend,
  type SupervisorChannelType,
  type SupervisorConfigPatch,
  type SupervisorSnapshotView,
} from "../../api.ts";
import { CheckIcon, CopyIcon, RefreshIcon } from "../Icons.tsx";

interface RemoteSupervisorPanelProps {
  token: string;
}

const CHANNEL_PLACEHOLDERS: Record<SupervisorChannelType, string> = {
  ntfy: "https://ntfy.sh/你的私密频道",
  feishu: "https://open.feishu.cn/open-apis/bot/v2/hook/...",
  wecom: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...",
  webhook: "https://example.com/webhook",
};

function tailscaleStatusBadge(state: RemoteTailscaleState | null): {
  label: string;
  tone: "ok" | "warn" | "muted";
} {
  if (!state) return { label: "检测中", tone: "muted" };
  if (state.enabled) {
    return { label: "已开启", tone: "ok" };
  }
  if (!state.tailscale.installed) {
    return { label: "未安装", tone: "muted" };
  }
  if (state.tailscale.running && state.tailscale.selfIp) {
    return { label: `已就绪 ${state.tailscale.selfIp}`, tone: "ok" };
  }
  return { label: "未运行", tone: "warn" };
}

function deliveryKindLabel(kind: string): string {
  switch (kind) {
    case "approval_required":
      return "待审批";
    case "run_failed":
      return "运行失败";
    case "round_verified":
      return "待合并";
    default:
      return "测试";
  }
}

export function RemoteSupervisorPanel({ token }: RemoteSupervisorPanelProps) {
  const [remote, setRemote] = useState<RemoteTailscaleState | null>(null);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteFeedback, setRemoteFeedback] = useState<string | null>(null);
  const [pairTicket, setPairTicket] = useState<PairingTicket | null>(null);
  const [copiedPair, setCopiedPair] = useState(false);
  const [copiedRemoteUrl, setCopiedRemoteUrl] = useState(false);

  const [supervisor, setSupervisor] = useState<SupervisorSnapshotView | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [approvalRequired, setApprovalRequired] = useState(true);
  const [runFailed, setRunFailed] = useState(true);
  const [roundVerified, setRoundVerified] = useState(true);
  const [aiEnabled, setAiEnabled] = useState(false);
  const [aiBackend, setAiBackend] = useState<SupervisorAiBackend>("deepseek-api");
  const [aiApiKeyInput, setAiApiKeyInput] = useState("");
  const [aiBaseUrl, setAiBaseUrl] = useState("");
  const [aiModel, setAiModel] = useState("");
  const [showAiAdvanced, setShowAiAdvanced] = useState(false);
  const [channelType, setChannelType] = useState<SupervisorChannelType>("ntfy");
  const [channelUrl, setChannelUrl] = useState("");
  const [supBusy, setSupBusy] = useState(false);
  const [supFeedback, setSupFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [confirmClearAiKey, setConfirmClearAiKey] = useState(false);

  const syncSupervisorForm = useCallback((snap: SupervisorSnapshotView) => {
    setSupervisor(snap);
    setEnabled(snap.config.enabled);
    setApprovalRequired(snap.config.triggers.approvalRequired);
    setRunFailed(snap.config.triggers.runFailed);
    setRoundVerified(snap.config.triggers.roundVerified);
    setAiEnabled(snap.config.aiTriage.enabled);
    setAiBackend(snap.config.aiTriage.backend);
    setAiBaseUrl(snap.config.aiTriage.baseUrl ?? "");
    setAiModel(snap.config.aiTriage.model ?? "");
    setChannelType(snap.config.channel.type);
    setChannelUrl(snap.config.channel.url);
  }, []);

  const refreshRemote = useCallback(async () => {
    if (!token) return;
    setRemoteBusy(true);
    setRemoteFeedback(null);
    try {
      const next = await fetchTailscaleRemote(token);
      setRemote(next);
      if (!next.enabled) setPairTicket(null);
    } catch (err) {
      setRemoteFeedback(err instanceof Error ? err.message : "刷新失败");
    } finally {
      setRemoteBusy(false);
    }
  }, [token]);

  const refreshSupervisor = useCallback(async () => {
    if (!token) return;
    try {
      const snap = await fetchSupervisorState(token);
      syncSupervisorForm(snap);
    } catch {
      /* ignore initial fetch error */
    }
  }, [token, syncSupervisorForm]);

  useEffect(() => {
    void refreshRemote();
    void refreshSupervisor();
  }, [refreshRemote, refreshSupervisor]);

  const handleToggleTailscale = async () => {
    if (!token || remoteBusy) return;
    setRemoteBusy(true);
    setRemoteFeedback(null);
    try {
      if (remote?.enabled) {
        await disableTailscaleRemote(token);
        setPairTicket(null);
      } else {
        await enableTailscaleRemote(token);
      }
      const next = await fetchTailscaleRemote(token);
      setRemote(next);
    } catch (err) {
      setRemoteFeedback(err instanceof Error ? err.message : "操作失败");
    } finally {
      setRemoteBusy(false);
    }
  };

  const handleCreatePair = async () => {
    if (!token || remoteBusy) return;
    setRemoteBusy(true);
    setRemoteFeedback(null);
    try {
      const ticket = await createRemotePairLink(token);
      setPairTicket(ticket);
      setCopiedPair(false);
    } catch (err) {
      setRemoteFeedback(err instanceof Error ? err.message : "生成配对链接失败");
    } finally {
      setRemoteBusy(false);
    }
  };

  const handleCopyPairUrl = () => {
    if (!pairTicket?.pairUrl) return;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(pairTicket.pairUrl).then(() => {
        setCopiedPair(true);
        window.setTimeout(() => setCopiedPair(false), 1600);
      });
    }
  };

  const handleCopyRemoteUrl = () => {
    const targetUrl = remote?.remoteUrl ?? remote?.magicDnsUrl;
    if (!targetUrl) return;
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(targetUrl).then(() => {
        setCopiedRemoteUrl(true);
        window.setTimeout(() => setCopiedRemoteUrl(false), 1600);
      });
    }
  };

  const handleRevokeDevices = async () => {
    if (!token || remoteBusy) return;
    setRemoteBusy(true);
    setRemoteFeedback(null);
    try {
      await revokeRemoteDevices(token);
      setConfirmRevoke(false);
      setPairTicket(null);
      const next = await fetchTailscaleRemote(token);
      setRemote(next);
    } catch (err) {
      setRemoteFeedback(err instanceof Error ? err.message : "撤销设备失败");
    } finally {
      setRemoteBusy(false);
    }
  };

  const buildAiTriagePatch = (): NonNullable<SupervisorConfigPatch["aiTriage"]> => {
    const patch: NonNullable<SupervisorConfigPatch["aiTriage"]> = {
      enabled: aiEnabled,
      backend: aiBackend,
      baseUrl: aiBaseUrl.trim() || null,
      model: aiModel.trim() || null,
    };
    if (aiApiKeyInput.trim()) {
      patch.apiKey = aiApiKeyInput.trim();
    }
    return patch;
  };

  const persistSupervisor = async (nextEnabled = enabled) => {
    if (!token || supBusy) return;
    setSupBusy(true);
    setSupFeedback(null);
    try {
      const snap = await saveSupervisorConfig(token, {
        enabled: nextEnabled,
        triggers: {
          approvalRequired,
          runFailed,
          roundVerified,
        },
        aiTriage: buildAiTriagePatch(),
        channel: {
          type: channelType,
          url: channelUrl.trim(),
        },
      });
      syncSupervisorForm(snap);
      setAiApiKeyInput("");
      setSupFeedback({ ok: true, text: "已保存" });
    } catch (err) {
      setSupFeedback({
        ok: false,
        text: err instanceof Error ? err.message : "保存失败",
      });
    } finally {
      setSupBusy(false);
    }
  };

  const handleClearAiApiKey = async () => {
    if (!token || supBusy) return;
    setSupBusy(true);
    setSupFeedback(null);
    try {
      const snap = await saveSupervisorConfig(token, {
        aiTriage: { apiKey: "" },
      });
      setSupervisor(snap);
      setConfirmClearAiKey(false);
      setAiApiKeyInput("");
      setSupFeedback({ ok: true, text: "已清除专用 Key，将复用全局 Key" });
    } catch (err) {
      setSupFeedback({
        ok: false,
        text: err instanceof Error ? err.message : "清除失败",
      });
    } finally {
      setSupBusy(false);
    }
  };

  const handleToggleSupervisor = () => {
    const nextEnabled = !enabled;
    setEnabled(nextEnabled);
    if (nextEnabled && !channelUrl.trim()) {
      setSupFeedback({ ok: false, text: "请先填写推送地址再保存启用" });
      return;
    }
    void persistSupervisor(nextEnabled);
  };

  const handleTestNotify = async () => {
    if (!token || supBusy) return;
    setSupBusy(true);
    setSupFeedback(null);
    try {
      // Save current URL/channel first so test uses what the user typed
      if (channelUrl.trim()) {
        const snap = await saveSupervisorConfig(token, {
          enabled,
          triggers: { approvalRequired, runFailed, roundVerified },
          aiTriage: buildAiTriagePatch(),
          channel: { type: channelType, url: channelUrl.trim() },
        });
        syncSupervisorForm(snap);
        setAiApiKeyInput("");
      }
      const res = await sendSupervisorTestNotify(token);
      await refreshSupervisor();
      setSupFeedback(
        res.delivered
          ? { ok: true, text: "测试通知已发送" }
          : { ok: false, text: res.error ? `发送失败：${res.error}` : "发送失败" },
      );
    } catch (err) {
      setSupFeedback({
        ok: false,
        text: err instanceof Error ? err.message : "测试通知失败",
      });
    } finally {
      setSupBusy(false);
    }
  };

  const badge = tailscaleStatusBadge(remote);
  const recentTop3 = (supervisor?.recentDeliveries ?? []).slice(0, 3);
  const aiApiKeyConfigured = supervisor?.config.aiTriage.apiKeyConfigured ?? false;
  const aiMaskedApiKey = supervisor?.config.aiTriage.maskedApiKey ?? null;

  return (
    <div className="remote-supervisor-stack">
      <section className="soft-card" aria-label="tailscale-remote-access">
        <div className="row-between">
          <div className="remote-card-title">
            <h3>Tailscale 远程访问</h3>
            <span className={`tag ${badge.tone}`}>{badge.label}</span>
          </div>
          <div className="btn-row">
            <button
              type="button"
              className="btn btn-soft btn-xs"
              disabled={remoteBusy}
              onClick={() => void refreshRemote()}
            >
              <RefreshIcon size={12} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              className={remote?.enabled ? "btn btn-soft btn-xs" : "btn btn-primary btn-xs"}
              disabled={remoteBusy || (!remote?.enabled && !remote?.tailscale.running)}
              onClick={() => void handleToggleTailscale()}
            >
              {remote?.enabled ? "关闭" : "开启"}
            </button>
          </div>
        </div>

        {remote && !remote.tailscale.installed && (
          <div className="remote-hint-line">
            <span>需先安装 Tailscale：</span>
            <code>tailscale.com/download</code>
          </div>
        )}

        {remote?.enabled && (
          <div className="remote-pair-block">
            <div className="remote-pair-chip-wrap">
              <div className="provider-cmd-chip remote-pair-chip">
                <code>{remote.remoteUrl ?? remote.magicDnsUrl}</code>
                <button
                  type="button"
                  className="provider-cmd-copy"
                  aria-label="复制固定远程地址"
                  title="复制固定远程地址"
                  onClick={handleCopyRemoteUrl}
                >
                  {copiedRemoteUrl ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                </button>
              </div>
              <button
                type="button"
                className="btn btn-soft btn-xs"
                disabled={remoteBusy}
                onClick={() => void handleCreatePair()}
              >
                生成手机配对链接
              </button>
            </div>
            <span className="muted">固定地址，一次配对后长期有效</span>
            {pairTicket && (
              <div className="remote-pair-chip-wrap">
                <div className="provider-cmd-chip remote-pair-chip">
                  <code>{pairTicket.pairUrl}</code>
                  <button
                    type="button"
                    className="provider-cmd-copy"
                    aria-label="复制手机配对链接"
                    title="复制配对链接"
                    onClick={handleCopyPairUrl}
                  >
                    {copiedPair ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                  </button>
                </div>
                <span className="muted">5 分钟内单次有效</span>
              </div>
            )}
          </div>
        )}

        {(remote?.pairedDeviceCount ?? 0) > 0 && (
          <div className="row-between">
            <span className="muted">已配对设备：{remote?.pairedDeviceCount} 台</span>
            <div className="btn-row">
              {confirmRevoke ? (
                <>
                  <button
                    type="button"
                    className="btn btn-danger-soft btn-xs"
                    disabled={remoteBusy}
                    onClick={() => void handleRevokeDevices()}
                  >
                    {remoteBusy ? "撤销中…" : "确认撤销全部"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-soft btn-xs"
                    disabled={remoteBusy}
                    onClick={() => setConfirmRevoke(false)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-soft btn-xs"
                  disabled={remoteBusy}
                  onClick={() => setConfirmRevoke(true)}
                >
                  撤销全部
                </button>
              )}
            </div>
          </div>
        )}

        {remoteFeedback && (
          <div className="provider-error-line" role="status">
            {remoteFeedback}
          </div>
        )}
      </section>

      <section className="soft-card" aria-label="ai-supervisor-notifications">
        <div className="row-between">
          <h3>AI 值守与通知</h3>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="启用 AI 值守与通知"
            className={`dev-switch ${enabled ? "on" : ""}`}
            disabled={supBusy}
            onClick={handleToggleSupervisor}
          >
            <span className="dev-switch-thumb" />
          </button>
        </div>

        {!enabled ? (
          <p className="supervisor-collapsed-summary">
            开启后将在待审批、运行失败或待合并时自动推送通知
          </p>
        ) : (
        <div className="supervisor-controls">
          <div className="supervisor-trigger-row" role="group" aria-label="触发事件">
            <button
              type="button"
              className={`trigger-pill ${approvalRequired ? "active" : ""}`}
              aria-pressed={approvalRequired}
              onClick={() => setApprovalRequired((prev) => !prev)}
            >
              待审批
            </button>
            <button
              type="button"
              className={`trigger-pill ${runFailed ? "active" : ""}`}
              aria-pressed={runFailed}
              onClick={() => setRunFailed((prev) => !prev)}
            >
              运行失败
            </button>
            <button
              type="button"
              className={`trigger-pill ${roundVerified ? "active" : ""}`}
              aria-pressed={roundVerified}
              onClick={() => setRoundVerified((prev) => !prev)}
            >
              验收待合并
            </button>
          </div>

          <div className="supervisor-triage-row">
            <div className="supervisor-triage-toggle">
              <span>AI 摘要降噪</span>
              <button
                type="button"
                role="switch"
                aria-checked={aiEnabled}
                aria-label="AI 摘要降噪"
                className={`dev-switch ${aiEnabled ? "on" : ""}`}
                onClick={() => setAiEnabled((prev) => !prev)}
              >
                <span className="dev-switch-thumb" />
              </button>
            </div>
            <div className="supervisor-triage-controls">
              <select
                className="ctrl supervisor-select"
                aria-label="AI 摘要后端"
                disabled={!aiEnabled}
                value={aiBackend}
                onChange={(e) => setAiBackend(e.target.value as SupervisorAiBackend)}
              >
                <option value="deepseek-api">DeepSeek API</option>
                <option value="openai-api">OpenAI API</option>
              </select>
              <button
                type="button"
                className={`btn btn-soft btn-xs supervisor-advanced-toggle ${showAiAdvanced ? "is-open" : ""}`}
                disabled={!aiEnabled}
                aria-expanded={showAiAdvanced}
                onClick={() => setShowAiAdvanced((prev) => !prev)}
              >
                自定义接口/模型
              </button>
            </div>
          </div>

          {aiEnabled && (
            <div className="supervisor-ai-config">
              <div className="supervisor-apikey-row">
                <input
                  type="password"
                  className="ctrl supervisor-apikey-input"
                  aria-label="值守专用 API Key"
                  autoComplete="off"
                  value={aiApiKeyInput}
                  onChange={(e) => setAiApiKeyInput(e.target.value)}
                  placeholder={
                    aiApiKeyConfigured
                      ? `已配置专用 Key (${aiMaskedApiKey ?? "***"})，留空保持不变`
                      : "值守专用 API Key（留空则复用全局 Key）"
                  }
                />
                {aiApiKeyConfigured && (
                  <>
                    <span className="tag ok supervisor-apikey-badge">
                      专用 Key: {aiMaskedApiKey ?? "***"}
                    </span>
                    {confirmClearAiKey ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-danger-soft btn-xs"
                          disabled={supBusy}
                          onClick={() => void handleClearAiApiKey()}
                        >
                          {supBusy ? "清除中…" : "确认清除"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-soft btn-xs"
                          disabled={supBusy}
                          onClick={() => setConfirmClearAiKey(false)}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-soft btn-xs"
                        disabled={supBusy}
                        onClick={() => setConfirmClearAiKey(true)}
                      >
                        清除
                      </button>
                    )}
                  </>
                )}
              </div>

              {showAiAdvanced && (
                <div className="supervisor-advanced-row">
                  <input
                    type="url"
                    className="ctrl supervisor-advanced-input"
                    aria-label="值守自定义 Base URL"
                    value={aiBaseUrl}
                    onChange={(e) => setAiBaseUrl(e.target.value)}
                    placeholder="可选，如 https://api.deepseek.com"
                  />
                  <input
                    type="text"
                    className="ctrl supervisor-advanced-input"
                    aria-label="值守自定义模型名"
                    value={aiModel}
                    onChange={(e) => setAiModel(e.target.value)}
                    placeholder="可选，如 deepseek-chat / gpt-5-mini"
                  />
                </div>
              )}
            </div>
          )}

          <div className="supervisor-channel-row">
            <select
              className="ctrl supervisor-channel-type"
              aria-label="推送通道类型"
              value={channelType}
              onChange={(e) => setChannelType(e.target.value as SupervisorChannelType)}
            >
              <option value="ntfy">ntfy (安卓)</option>
              <option value="feishu">飞书</option>
              <option value="wecom">企业微信</option>
              <option value="webhook">Webhook</option>
            </select>
            <input
              type="url"
              className="ctrl supervisor-channel-url"
              aria-label="推送通道地址"
              value={channelUrl}
              onChange={(e) => setChannelUrl(e.target.value)}
              placeholder={CHANNEL_PLACEHOLDERS[channelType]}
            />
            <button
              type="button"
              className="btn btn-primary btn-xs"
              disabled={supBusy}
              onClick={() => void persistSupervisor(enabled)}
            >
              保存
            </button>
            <button
              type="button"
              className="btn btn-soft btn-xs"
              disabled={supBusy || !channelUrl.trim()}
              onClick={() => void handleTestNotify()}
            >
              测试通知
            </button>
          </div>
        </div>
        )}

        {supFeedback && (
          <div
            className={supFeedback.ok ? "supervisor-feedback ok" : "provider-error-line"}
            role="status"
          >
            {supFeedback.text}
          </div>
        )}

        {recentTop3.length > 0 && (
          <div className="supervisor-deliveries" aria-label="最近推送记录">
            {recentTop3.map((item) => (
              <span
                key={item.id}
                className={`tag ${item.suppressed ? "muted" : item.delivered ? "ok" : "err"}`}
                title={item.error || item.summary}
              >
                {deliveryKindLabel(item.eventKind)} ·{" "}
                {item.suppressed ? "已降噪" : item.delivered ? "已送达" : "失败"}
              </span>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
