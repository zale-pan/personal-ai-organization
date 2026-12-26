import { useLayoutEffect, useRef, type ReactNode } from "react";
import { avatarInitial, roleToneIndex } from "../role-tone.ts";
import { CloseIcon } from "./Icons.tsx";
import { ConversationOutline, type OutlineProps } from "./ConversationOutline.tsx";
import type { Role } from "../types.ts";
import type { DirectBuildItem } from "./DirectBuildCard.tsx";
import type { DevelopmentRoundSummary } from "./DevelopmentRound.tsx";
import type { PlanSummary } from "./PlanCard.tsx";

import type { WorkSummary } from "../../../../packages/graph/work-summary.ts";
import { workProgressText } from "./reviewMessage.ts";
import { groupCriteria } from "./reviewCriteria.ts";
import { activeRoundLabel, checkSummary, roundRejection } from "./roundProgress.ts";
import "./StudioInspector.css";

export interface StudioInspectorProps {
  work: WorkSummary[];
  canReview: boolean;
  onWork: (item:WorkSummary)=>void;
  openReview: (kind:"direct"|"round",id:string,initialPath?:string)=>void;
  roles: Role[];
  workMode: "plan" | "build";
  outline?: OutlineProps;
  drawer?: boolean;
  readOnly: boolean;
  plans: PlanSummary[];
  developmentRounds: DevelopmentRoundSummary[];
  directBuilds: DirectBuildItem[];
  onMentionRole: (role: Role) => void;
  onOpenMembers: (opener: HTMLElement | null) => void;
  onOpenTasks: (opener: HTMLElement | null) => void;
  onHandoff?: () => void;
}

export function InspectorDrawer({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog ref={ref} className="margin-drawer-panel" aria-label="右侧栏"
      onCancel={event => { event.preventDefault(); onClose(); }}
      onClick={event => {
        if (event.target === event.currentTarget && event.clientX < event.currentTarget.getBoundingClientRect().left) onClose();
      }}>
      <header>
        <strong>会话详情</strong>
        <button type="button" className="header-action-btn icon-only" onClick={onClose} aria-label="关闭右侧栏">
          <CloseIcon size={16}/>
        </button>
      </header>
      {children}
    </dialog>
  );
}

function memberSubtitle(role: Role): string {
  const model = role.model?.trim();
  const backend = role.backend && role.backend !== "none"
    ? role.backend
    : role.agentConfig && role.agentConfig !== "none"
      ? role.agentConfig
      : "";
  if (model) return model;
  if (backend) return backend;
  return "未配置模型";
}

function isMemberReady(role: Role): boolean {
  return role.configValid !== false && ["ready", "running", "configured"].includes(role.providerStatus);
}

function memberStatusDotClass(role: Role): "ready" | "warn" | "muted" {
  if (role.configValid === false) return "warn";
  if (role.providerStatus === "ready" || role.providerStatus === "running") return "ready";
  if (["configured", "checking", "unchecked"].includes(role.providerStatus)) return "muted";
  return "warn";
}

function memberStatusTooltip(role: Role): string {
  if (role.configValid === false) return "未就绪";
  switch (role.providerStatus) {
    case "checking":
      return "检测中";
    case "unchecked":
      return "待检测";
    case "configured":
      return "已配置";
    case "ready":
      return "可连接";
    case "running":
      return "运行中";
    case "auth_required":
      return "需登录";
    case "error":
      return "异常";
    case "disconnected":
      return "未连接";
    default:
      return "未就绪";
  }
}

export function StudioInspector({
  work, onWork, openReview, canReview,
  roles,
  workMode,
  outline, drawer,
  readOnly,
  plans,
  developmentRounds,
  directBuilds,
  onMentionRole,
  onOpenMembers,
  onOpenTasks,
  onHandoff,
}: StudioInspectorProps) {
  const focus = work[0];
  const direct = focus?.kind==="direct" ? directBuilds.find(b=>b.id===focus.id) : undefined;
  const round = focus?.kind==="round" ? developmentRounds.find(r=>r.id===focus.id) : undefined;
  const progress = focus && workProgressText(focus, round);
  const rejection = round && roundRejection(round, outline?.messages ?? []);
  const activity = round && activeRoundLabel(round, roles);
  const plan = round ? plans.find(p => p.planId === round.planId && p.version === round.planVersion)
    : focus?.kind === "plan" ? plans.filter(p => p.planId === focus.id).sort((a, b) => b.version - a.version)[0] : undefined;
  const conflicts = new Set(round?.conflicts?.map(file => file.path));
  const { manual, commands } = groupCriteria(plan?.acceptance ?? []);
  const files = direct?.files ?? round?.submission?.files ?? [];
  const paths = [...new Set([...conflicts, ...files.map(file => file.path)])];
  const stats = new Map(direct?.files.map(file => [file.path, file]));
  const partial = (round?.applyHistory ?? direct?.applyHistory)?.status === "partial";
  const showDetail = focus?.group === "queued" || direct?.errorMessage || round?.failureReason || (!plan && !direct && !round);
  const canLocate = !direct || (direct.state !== "discarded" && (direct.state !== "ready" || direct.changedFilesCount > 0));
  const fileRow = (path: string) => {
    const file = stats.get(path);
    return (
      <button key={path} type="button" disabled={!canReview || !focus.review}
        onClick={() => openReview(direct ? "direct" : "round", focus.id, path)} title={path}>
        <code>{path}</code>
        {conflicts.has(path) ? <span className="inspector-conflict">有冲突</span>
          : file?.unavailableReason ? <span>无法核对</span>
          : file ? <span>+{file.additions} −{file.deletions}</span>
          : canReview && focus.review ? <span aria-hidden="true">→</span> : null}
      </button>
    );
  };
  return (
    <aside className="studio-inspector" aria-label="会话详情">
      {focus && <section className="inspector-card at-summary">
        <header className="inspector-card-head">
          <h2 className="inspector-card-title">当前进度</h2>
          <button type="button" className="inspector-link-btn" onClick={e=>onOpenTasks(e.currentTarget)}>全部任务</button>
        </header>
        <div className="at-line">
          <i className={"at-signal "+focus.group}/><strong>{rejection ? "独立验收 · 未通过" : activity || progress.label}</strong>
          {canLocate && <button type="button" className="inspector-link-btn inspector-locate"
            onClick={() => onWork({ ...focus, review: false })}>
            {focus.kind === "task" || focus.kind === "job" ? "查看任务关系" : "定位当前进度"}
          </button>}
        </div>
        <p>{focus.title}</p>
        {rejection ? <>
          {rejection.reason && <p className="round-reason">{rejection.reason}</p>}
          {rejection.id && outline && <button type="button" className="inspector-link-btn inspector-opinion"
            onClick={() => outline.jump(rejection.id)}>查看验收原文</button>}
        </> : showDetail && progress.detail && <p className="meta">{progress.detail}</p>}
        {partial && <p className="at-warning">仅部分文件写入成功，请核对写入记录。</p>}
        {paths.length>0 && <div className="at-files">
          <strong>文件改动 · {paths.length}</strong>
          {paths.slice(0, 5).map(fileRow)}
          {paths.length > 5 && <details key={focus.id}>
            <summary>其余 {paths.length - 5} 个文件</summary>
            {paths.slice(5).map(fileRow)}
          </details>}
        </div>}
        {!!manual.length && <div className="at-criteria">
          <strong>验收条件 · {manual.length}</strong>
          {manual.map((c,index)=><p key={c.id}>{index + 1}. {c.text}</p>)}
        </div>}
        {(!!commands.length || !!round?.checks?.length) && <div className="at-criteria">
          <strong>自动化检查 · {commands.length || round?.checks?.length}</strong>
          {commands.map(c => <p key={c.id}><code>{c.text}</code></p>)}
          {!!round?.checks?.length && <p>{checkSummary(round.checks)}</p>}
        </div>}
      </section>}
      {outline && <ConversationOutline key={outline.scope} {...outline} />}
      <section className="inspector-card" aria-label="团队成员">
        <header className="inspector-card-head">
          <div className="inspector-card-title-row">
            <h2 className="inspector-card-title">团队成员</h2>
            {!!roles.length && <span className="inspector-count">{roles.length}</span>}
          </div>
          {!!roles.length && <button
            type="button"
            className="inspector-link-btn"
            onClick={(e) => onOpenMembers(e.currentTarget)}
          >
            管理
          </button>}
        </header>

        {roles.length === 0 ? (
          <div className="inspector-empty-team">
            <button
              type="button"
              className="btn btn-soft inspector-full-btn"
              onClick={(e) => onOpenMembers(e.currentTarget)}
            >
              添加第一位 AI 成员
            </button>
          </div>
        ) : (
          <ul className="inspector-member-list">
            {roles.map((role) => {
              const toneIndex = roleToneIndex(role.id || role.name);
              const isReady = isMemberReady(role);
              const dotClass = memberStatusDotClass(role);
              const statusText = memberStatusTooltip(role);
              const model = memberSubtitle(role);
              return (
                <li key={role.id}>
                  <button
                    type="button"
                    className={`inspector-member-row role-tone-${toneIndex}${isReady ? "" : " is-unready"}`}
                    disabled={isReady && readOnly}
                    title={model + " · " + (
                      isReady
                        ? `点击 @ 提及 ${role.name}（${role.providerStatus === "configured" ? "已配置，尚未测试连接" : statusText}）`
                        : `配置未就绪（${statusText}），点击前往配置`
                    )}
                    onClick={(e) => {
                      if (isReady) {
                        onMentionRole(role);
                      } else {
                        onOpenMembers(e.currentTarget);
                      }
                    }}
                  >
                    <span className="inspector-member-avatar" aria-hidden="true">
                      {avatarInitial(role.name)}
                    </span>
                    <span className="inspector-member-info">
                      <span className="inspector-member-name">{role.name}</span>
                    </span>
                    <span className="inspector-member-right">
                      <span className="inspector-at-cue" aria-hidden="true">
                        {isReady ? "@" : "配置"}
                      </span>
                      <span
                        className={`signal inspector-signal ${dotClass === "warn" ? "signal-warn" : ""}`}
                        title={statusText}
                      >
                        <span
                          className={
                            role.providerStatus === "running" && role.configValid !== false
                              ? "sig-running"
                              : dotClass === "ready"
                                ? "sig-queued"
                                : "sig-unknown"
                          }
                          aria-hidden="true"
                        />
                        <span>{statusText}</span>
                      </span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>


      {(drawer || readOnly || workMode === "build") && <section className="inspector-card" aria-label="当前会话">
        {(readOnly || workMode === "build") && <p className="inspector-next-mode">
          {readOnly ? "恢复副本只读" : "下一条消息将修改副本"}
        </p>}

        {drawer && <button
          type="button"
          className="inspector-handoff-link"
          disabled={readOnly || !onHandoff}
          title={readOnly ? "恢复副本只读，无法流转" : "编辑交接内容，转到新对话或已有对话"}
          onClick={onHandoff}
        >
          流转到其他对话 →
        </button>}
      </section>}

    </aside>
  );
}
