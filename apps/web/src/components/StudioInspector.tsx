import { useLayoutEffect, useRef, type ReactNode } from "react";
import { avatarInitial, roleToneIndex } from "../role-tone.ts";
import { CloseIcon } from "./Icons.tsx";
import type { Role } from "../types.ts";
import type { DirectBuildItem } from "./DirectBuildCard.tsx";
import type { DevelopmentRoundSummary } from "./DevelopmentRound.tsx";
import type { PlanSummary } from "./PlanCard.tsx";

import type { WorkSummary } from "../../../../packages/graph/work-summary.ts";

export interface StudioInspectorProps {
  work: WorkSummary[];
  canReview: boolean;
  onWork: (item:WorkSummary)=>void;
  openReview: (kind:"direct"|"round",id:string,initialPath?:string)=>void;
  roles: Role[];
  workMode: "plan" | "build";
  messageCount: number;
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
  return role.configValid !== false && (role.providerStatus === "ready" || role.providerStatus === "running");
}

function memberStatusDotClass(role: Role): "ready" | "warn" | "muted" {
  if (role.configValid === false) return "warn";
  if (role.providerStatus === "ready" || role.providerStatus === "running") return "ready";
  if (
    role.providerStatus === "unconfigured" ||
    role.providerStatus === "error" ||
    role.providerStatus === "auth_required" ||
    role.providerStatus === "disconnected"
  ) {
    return "warn";
  }
  return "warn";
}

function memberStatusTooltip(role: Role): string {
  if (role.configValid === false) return "未就绪";
  switch (role.providerStatus) {
    case "ready":
      return "在线";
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
  messageCount,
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
  const plan = plans.find(p=>p.planId===(round?.planId ?? focus?.id));
  const files = direct?.files ?? round?.submission?.files ?? [];
  return (
    <aside className="studio-inspector" aria-label="会话详情">
      {focus && <section className="inspector-card at-summary">
        <header className="inspector-card-head">
          <h2 className="inspector-card-title">当前进度</h2>
          <button type="button" className="inspector-link-btn" onClick={e=>onOpenTasks(e.currentTarget)}>全部任务</button>
        </header>
        <div className="at-line"><i className={"at-signal "+focus.group}/><strong>{focus.label}</strong></div>
        <p>{focus.title}</p>
        <p className="meta">{focus.detail}</p>
        {files.length>0 && <div className="at-files">
          <strong>文件改动 · {files.length}</strong>
          {files.slice(0,5).map(file=><button key={file.path} type="button"
            disabled={!canReview || !focus.review}
            onClick={()=>openReview(direct?"direct":"round",focus.id,file.path)} title={file.path}>
            <code>{file.path}</code>
            {"additions" in file && (file.unavailableReason ? <span>无法核对</span> : <span>+{file.additions} −{file.deletions}</span>)}
          </button>)}
        </div>}
        {plan && <div className="at-criteria">
          <strong>验收条件 · {plan.acceptance.length}</strong>
          {plan.acceptance.slice(0,4).map(c=><p key={c.id}>{c.id}　{c.assertion.replace(/^\[独立审查\]\s*/, "")}</p>)}
          {!!round?.checks?.length && <p>自动检查通过 {round.checks.filter(c=>c.exitCode===0).length} / {round.checks.length}</p>}
        </div>}
        {direct && <p className="at-warning">快速修改未经独立验收</p>}
        {focus.group==="attention" && focus.review && <p className="meta">{round?.conflicts?.length || direct?.applyHistory?.status==="partial" ? "请先检查写入记录与冲突。" : "请核对改动，再决定是否写入项目。"}</p>}
        <button type="button" className="btn btn-primary at-full" onClick={()=>onWork(focus)}>
          {focus.review && canReview ? "打开审查" : "定位当前进度"} →
        </button>
      </section>}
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
              return (
                <li key={role.id}>
                  <button
                    type="button"
                    className={`inspector-member-row role-tone-${toneIndex}${isReady ? "" : " is-unready"}`}
                    disabled={isReady && readOnly}
                    title={
                      isReady
                        ? `点击 @ 提及 ${role.name}（${statusText}）`
                        : `配置未就绪（${statusText}），点击前往配置`
                    }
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
                      <span className="inspector-member-sub">{memberSubtitle(role)}</span>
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


      <section className="inspector-card" aria-label="当前会话">
        <header className="inspector-card-head">
          <h2 className="inspector-card-title">当前会话</h2>
          <span
            className={`conv-mode-pill stamp ${workMode === "build" ? "build stamp-build" : "plan stamp-plan"}`}
            title={workMode === "build" ? "快速修改" : "讨论"}
          >
            {workMode === "build" ? "快速修改" : "讨论"}
          </span>
        </header>

        <dl className="inspector-meta-list">
          <div className="inspector-meta-row">
            <dt>权限</dt>
            <dd>
              {workMode === "build"
                ? "只修改副本 · 采纳后写入项目"
                : "只读讨论 · 不修改项目文件"}
            </dd>
          </div>
          {!!messageCount && <div className="inspector-meta-row">
            <dt>消息数</dt>
            <dd className="tabular-nums">{messageCount} 条</dd>
          </div>}
        </dl>

        <button
          type="button"
          className="inspector-handoff-link"
          disabled={readOnly || !onHandoff}
          title={readOnly ? "恢复副本只读，无法流转" : "编辑交接内容，转到新对话或已有对话"}
          onClick={onHandoff}
        >
          流转到其他对话 →
        </button>
      </section>

      {/* Section 3: Artifacts & Tasks */}
    </aside>
  );
}
