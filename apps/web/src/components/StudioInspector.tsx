import { avatarInitial, roleToneIndex } from "../role-tone.ts";
import type { Role } from "../types.ts";
import type { DirectBuildItem } from "./DirectBuildCard.tsx";
import type { DevelopmentRoundSummary } from "./DevelopmentRound.tsx";
import type { PlanSummary } from "./PlanCard.tsx";

export interface StudioInspectorProps {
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
  onHandoff: () => void;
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

function compactPlanStatus(state: PlanSummary["state"]): { label: string; stampClass: string } {
  switch (state) {
    case "approved":
      return { label: "方案已批准", stampClass: "stamp stamp-plan" };
    case "review_pending": return { label: "方案审核中", stampClass: "stamp stamp-review" };
    case "awaiting_user":
      return { label: "待你批准", stampClass: "stamp stamp-review" };
    case "rejected":
      return { label: "已驳回", stampClass: "stamp stamp-rejected" };
    default:
      return { label: "方案", stampClass: "stamp stamp-plan" };
  }
}

function compactRoundStatus(round: DevelopmentRoundSummary): { label: string; stampClass: string } {
  if (round.applyHistory?.status === "reverted") return { label: "已回退", stampClass: "stamp stamp-plan" };
  if (round.closure?.status === "complete") return { label: "已收尾", stampClass: "stamp stamp-plan" };
  if (round.jobState === "cancelled") return { label: "实施已取消", stampClass: "stamp stamp-rejected" };
  if (round.state === "dispatched") {
    if (round.jobState === "succeeded") {
      return { label: "待验收", stampClass: "stamp stamp-review" };
    }
    if (
      round.jobState === "failed" ||
      round.jobState === "cancelled" ||
      round.jobState === "timed_out" ||
      round.jobState === "interrupted_unknown"
    ) {
      return { label: "待修正", stampClass: "stamp stamp-review" };
    }
    return { label: "实施", stampClass: "stamp stamp-build" };
  }
  switch (round.state) {
    case "applied":
      return { label: "已采纳", stampClass: "stamp stamp-adopted" };
    case "submitted": return { label: "待验收", stampClass: "stamp stamp-review" };
    case "verifying": return { label: "独立验收中", stampClass: "stamp stamp-review" };
    case "verified": return { label: "待采纳", stampClass: "stamp stamp-review" };
    case "unknown": return { label: "结果待核实", stampClass: "stamp stamp-review" };
    case "frozen": return { label: "待实施", stampClass: "stamp stamp-plan" };
    case "applying": return { label: "采纳中", stampClass: "stamp stamp-build" };
    case "running":
      return { label: "实施", stampClass: "stamp stamp-build" };
    case "apply_conflict": return { label: "采纳冲突", stampClass: "stamp stamp-review" };
    case "failed":
      return { label: "待修正", stampClass: "stamp stamp-review" };
    default:
      return { label: "方案", stampClass: "stamp stamp-plan" };
  }
}

export function StudioInspector({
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
  const readyDirectBuilds = directBuilds.filter(
    (b) => b.state === "ready" && b.changedFilesCount > 0,
  );
  const latestPlan = plans.length > 0 ? plans[plans.length - 1] : null;
  const latestRound = developmentRounds.length > 0 ? developmentRounds[developmentRounds.length - 1] : null;
  const roundPlan = plans.find(p => p.planId === latestRound?.planId && p.version === latestRound?.planVersion);
  const hasArtifacts = readyDirectBuilds.length > 0 || Boolean(latestPlan) || Boolean(latestRound);

  return (
    <aside className="studio-inspector" aria-label="工作区检查器">
      {/* Card 1: Team Roster */}
      <section className="inspector-card" aria-label="团队成员">
        <header className="inspector-card-head">
          <div className="inspector-card-title-row">
            <h2 className="inspector-card-title">团队成员</h2>
            <span className="inspector-count">{roles.length}</span>
          </div>
          <button
            type="button"
            className="inspector-link-btn"
            onClick={(e) => onOpenMembers(e.currentTarget)}
          >
            管理
          </button>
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

      {/* Section 2: Session & Handoff */}
      <section className="inspector-card" aria-label="当前会话">
        <header className="inspector-card-head">
          <h2 className="inspector-card-title">当前会话</h2>
          <span
            className={`conv-mode-pill stamp ${workMode === "build" ? "build stamp-build" : "plan stamp-plan"}`}
            title={workMode === "build" ? "Build 模式" : "Plan 模式"}
          >
            {workMode === "build" ? "实施" : "方案"}
          </span>
        </header>

        <dl className="inspector-meta-list">
          <div className="inspector-meta-row">
            <dt>权限</dt>
            <dd>
              {workMode === "build"
                ? "允许改代码 · 隔离工作区预览"
                : "只读讨论 · 不修改项目文件"}
            </dd>
          </div>
          <div className="inspector-meta-row">
            <dt>消息数</dt>
            <dd className="tabular-nums">{messageCount} 条</dd>
          </div>
        </dl>

        <button
          type="button"
          className="inspector-handoff-link"
          disabled={readOnly || messageCount === 0}
          title="将当前定稿内容交接到目标对话"
          onClick={onHandoff}
        >
          会话流转 →
        </button>
      </section>

      {/* Section 3: Artifacts & Tasks */}
      <section className="inspector-card" aria-label="产物与进展">
        <header className="inspector-card-head">
          <h2 className="inspector-card-title">证据与产物</h2>
          <button
            type="button"
            className="inspector-link-btn"
            onClick={(e) => onOpenTasks(e.currentTarget)}
          >
            任务图
          </button>
        </header>

        {!hasArtifacts ? (
          <p className="inspector-empty-note">暂无方案或代码改动</p>
        ) : (
          <div className="inspector-artifact-list">
            {readyDirectBuilds.map((build) => {
              return (
                <div key={build.id} className="inspector-artifact-item">
                  <div className="inspector-artifact-text">
                    <span className="inspector-artifact-title">
                      快速修改 · {build.changedFilesCount} 个文件
                    </span>
                    <span className="inspector-artifact-sub">{build.roleName}</span>
                  </div>
                  <span className="stamp stamp-review">待确认</span>
                </div>
              );
            })}

            {latestPlan && latestPlan !== roundPlan && (() => {
              const badge = compactPlanStatus(latestPlan.state);
              if (latestPlan.state === "rejected" && !latestPlan.reviewResultMessageId) badge.label = "已放弃";
              return (
                <div className="inspector-artifact-item">
                  <div className="inspector-artifact-text">
                    <span className="inspector-artifact-title" title={latestPlan.title}>
                      {latestPlan.title}
                    </span>
                    <span className="inspector-artifact-sub">方案 v{latestPlan.version}</span>
                  </div>
                  <span className={badge.stampClass}>{badge.label}</span>
                </div>
              );
            })()}

            {latestRound && (() => {
              const badge = compactRoundStatus(latestRound);
              return (
                <div className="inspector-artifact-item">
                  <div className="inspector-artifact-text">
                    <span className="inspector-artifact-title">
                      {roundPlan?.title ?? "开发轮次"} · v{latestRound.version}
                    </span>
                    <span className="inspector-artifact-sub">实施与验收</span>
                  </div>
                  <span className={badge.stampClass}>{badge.label}</span>
                </div>
              );
            })()}
          </div>
        )}
      </section>
    </aside>
  );
}
