import {
  BACKEND_CAPABILITIES,
  PROVIDER_STATUS_META,
  ROLE_KIND_LABELS,
  createInitialProjects,
} from "./data.js";

// Pure in-memory state — never writes to existing app's localStorage
const state = {
  projects: createInitialProjects(),
  activeProjectId: "proj-ledger",
  viewer: "owner",
  scenario: "normal", // normal | readonly | unknown | loading | empty
  navOpen: false,
  settingsOpen: false,
  settingsTab: "members", // members | tasks | queue | storage
  storageSubtab: "backup", // backup | space
  selectedTaskId: "T2",
  selectedRoundId: "T2-R2",
  loadedSummaries: {},
  selectedRunLogId: null,
  modal: null,
  drafts: {
    "proj-ledger": { intent: "discuss", body: "", mentions: [], attachments: [] },
    "proj-empty": { intent: "discuss", body: "", mentions: [], attachments: [] },
  },
  mentionOpen: false,
  plusMenuOpen: false,
  mentionActiveIdx: 0,
  editingRoleId: null,
  rejectReasonByPlan: {},
  lastOpenerId: "btn-open-settings",
};

function currentProject() {
  return state.projects[state.activeProjectId];
}

function currentDraft() {
  if (!state.drafts[state.activeProjectId]) {
    state.drafts[state.activeProjectId] = { intent: "discuss", body: "", mentions: [], attachments: [] };
  }
  return state.drafts[state.activeProjectId];
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatBytes(bytes) {
  if (bytes === null || bytes === undefined) return "未测量";
  if (bytes === 0) return "0 B";
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`;
}

function nowTime() {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function showToast(msg) {
  const root = document.getElementById("toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3000);
}

function roleById(project, id) {
  return project.roles.find((r) => r.id === id) || null;
}

function backendMeta(id) {
  return BACKEND_CAPABILITIES.find((b) => b.id === id) || null;
}

function roleDotClass(kind) {
  if (kind === "implementation") return "impl";
  if (kind === "review") return "rev";
  return "disc";
}

function isReadOnly(project) {
  return project.mode === "restored-read-only";
}

function pendingActionCount(project) {
  let count = 0;
  for (const item of project.timeline) {
    if (item.type === "card" && item.cardKind === "plan" && item.data.state === "awaiting_user") count++;
    if (
      item.type === "card" &&
      item.cardKind === "round_lifecycle" &&
      ["apply_conflict", "verified", "failed", "unknown"].includes(item.data.state) &&
      item.data.closureStatus !== "complete"
    ) {
      count++;
    }
  }
  if (project.queue.some((j) => j.state === "interrupted_unknown" && !j.unknownAcknowledged)) count++;
  return count;
}

function applyScenario(scenario) {
  state.scenario = scenario;
  state.navOpen = false;
  if (scenario === "empty") {
    state.activeProjectId = "proj-empty";
    state.selectedTaskId = "";
    state.selectedRoundId = "";
    showToast("已切换：空工作区");
  } else {
    state.activeProjectId = "proj-ledger";
    const proj = currentProject();
    if (scenario === "readonly") {
      proj.mode = "restored-read-only";
      proj.restoreInfo = {
        restoreId: "rst-demo-001",
        sourceRoot: "D:/Projects/personal-ledger",
        targetRoot: "D:/Restores/personal-ledger-readonly-01",
      };
      showToast("已切换：只读恢复副本（写入已禁用）");
    } else if (scenario === "unknown") {
      proj.mode = "read-write";
      proj.restoreInfo = null;
      if (!proj.queue.some((j) => j.state === "interrupted_unknown")) {
        proj.queue.unshift({
          id: "job-unk-99",
          sequence: 4,
          taskId: "T2",
          roundId: "T2-R2",
          backend: "codex-app-server",
          state: "interrupted_unknown",
          runId: "run-unk-99",
          note: "进程意外中断，结果未知（unknown）。系统不会自动重放，请显式确认。",
          unknownAcknowledged: false,
        });
      }
      if (!proj.timeline.some((t) => t.id === "card-unk-demo")) {
        proj.timeline.push({
          id: "card-unk-demo",
          type: "card",
          cardKind: "interrupted_unknown",
          time: nowTime(),
          data: {
            jobId: "job-unk-99",
            roundLabel: "round-002",
            reason: "宿主机休眠导致执行中断，当前结果未知（unknown）。",
            acknowledged: false,
          },
        });
      }
      showToast("已注入：中断未知恢复场景");
    } else if (scenario === "loading") {
      proj.mode = "read-write";
      proj.restoreInfo = null;
      showToast("已切换：加载中");
    } else {
      proj.mode = "read-write";
      proj.restoreInfo = null;
      showToast("已恢复：正常协作流");
    }
  }
  render();
}

// ==================== RENDER ====================

function render() {
  const app = document.getElementById("app");
  const project = currentProject();
  const noticesHtml = renderFloatingNotices(project);

  app.innerHTML = `
    ${renderFloatingTop(project)}
    ${noticesHtml ? `<div class="float-notice-wrap">${noticesHtml}</div>` : ""}
    ${state.navOpen ? renderNavOverlay(project) : ""}
    ${renderStream(project, Boolean(noticesHtml))}
    ${renderFloatingComposer(project)}
    ${state.settingsOpen ? renderSettingsDrawer(project) : ""}
  `;

  renderModal();
  bindDynamicEvents();
}

function renderFloatingTop(project) {
  const activeTask = project.tasks.find((t) => t.id === project.activeTaskId);
  const latestRound = activeTask?.rounds[activeTask.rounds.length - 1];
  const pending = pendingActionCount(project);

  return `
    <header class="float-top">
      <div class="float-top-left">
        <button type="button" class="pill-btn" id="btn-nav-toggle" data-action="toggle-nav" aria-expanded="${state.navOpen}" aria-label="打开项目与情景导航">
          <span aria-hidden="true">☰</span>
          <h1 class="pill-title">${escapeHtml(project.name)}</h1>
          <span class="dot-demo" title="设计演示 · 模拟数据"></span>
        </button>
      </div>

      <div class="float-top-right">
        ${
          activeTask
            ? `<button type="button" class="pill-btn hide-xs" data-action="open-settings" data-tab="tasks" title="查看任务流程">
                <span>${escapeHtml(activeTask.id)} · ${escapeHtml(latestRound?.label || "进行中")}</span>
                ${pending > 0 ? '<span class="dot-ping" aria-label="有待决定事项"></span>' : ""}
              </button>`
            : ""
        }
        <button type="button" class="pill-btn" id="btn-open-settings" data-action="open-settings" data-tab="members">
          <span>群设置</span>
          ${pending > 0 ? `<span class="tag warn">${pending}</span>` : ""}
        </button>
      </div>
    </header>
  `;
}

function renderFloatingNotices(project) {
  const parts = [];
  if (isReadOnly(project)) {
    parts.push(`
      <div class="float-notice warn" role="status">
        <span>恢复副本（只读）：禁止发送、派工与清理</span>
        <button type="button" class="btn btn-soft" data-action="return-original">返回原工作区</button>
      </div>
    `);
  }
  if (state.viewer !== "owner") {
    const r = roleById(project, state.viewer);
    parts.push(`
      <div class="float-notice info" role="status">
        <span>正在查看「${escapeHtml(r?.name || state.viewer)}」独立会话视角（仅群主可决策）</span>
        <button type="button" class="btn btn-soft" data-action="reset-viewer">切回群主</button>
      </div>
    `);
  }
  const unknownJob = project.queue.find((j) => j.state === "interrupted_unknown" && !j.unknownAcknowledged);
  if (unknownJob) {
    parts.push(`
      <div class="float-notice err" role="alert">
        <span>执行中断（unknown）：队列 #${unknownJob.sequence} 不会自动重放</span>
        <button type="button" class="btn btn-soft" data-action="open-settings" data-tab="queue">前往处理</button>
      </div>
    `);
  }
  return parts.join("");
}

function renderNavOverlay(project) {
  const projectsList = Object.values(state.projects);
  return `
    <div class="nav-backdrop" data-action="close-nav"></div>
    <aside class="float-nav-drawer" role="dialog" aria-label="项目与演示导航">
      <div class="nav-section">
        <div class="nav-section-head">
          <span>Personal AI Org · 模拟演示</span>
          <button type="button" class="btn btn-ghost" data-action="open-project-modal">+ 打开/新建</button>
        </div>
        ${projectsList
          .map(
            (p) => `
          <button type="button" class="nav-item ${p.id === state.activeProjectId ? "active" : ""}" data-action="switch-project" data-project-id="${p.id}">
            <span>${escapeHtml(p.name)} ${p.mode === "restored-read-only" ? "（只读）" : ""}</span>
            <span class="nav-item-sub mono">${escapeHtml(p.rootPath)}</span>
          </button>
        `
          )
          .join("")}
      </div>

      <div class="nav-section">
        <div class="nav-section-head"><span>视角切换</span></div>
        <select class="ctrl" aria-label="切换消息视角" data-action="change-viewer">
          <option value="owner" ${state.viewer === "owner" ? "selected" : ""}>群主视角（可决策）</option>
          ${project.roles
            .map((r) => `<option value="${r.id}" ${state.viewer === r.id ? "selected" : ""}>角色视角：${escapeHtml(r.name)}</option>`)
            .join("")}
        </select>
      </div>

      <div class="nav-section">
        <div class="nav-section-head"><span>快速入口</span></div>
        <div class="chip-wrap">
          <button type="button" class="soft-chip" data-action="open-settings" data-tab="members">成员与协作 (${project.roles.length})</button>
          <button type="button" class="soft-chip" data-action="open-settings" data-tab="tasks">任务流程</button>
          <button type="button" class="soft-chip" data-action="open-settings" data-tab="queue">执行与恢复</button>
          <button type="button" class="soft-chip" data-action="open-settings" data-tab="storage">备份与空间</button>
        </div>
      </div>

      <div class="nav-section">
        <div class="nav-section-head"><span>原型状态模拟</span></div>
        <div class="chip-wrap">
          ${[
            ["normal", "正常协作流"],
            ["readonly", "只读副本"],
            ["unknown", "中断未知"],
            ["loading", "加载中"],
            ["empty", "空工作区"],
          ]
            .map(
              ([k, label]) =>
                `<button type="button" class="soft-chip ${state.scenario === k ? "active" : ""}" data-action="set-scenario" data-scenario="${k}">${label}</button>`
            )
            .join("")}
        </div>
      </div>
    </aside>
  `;
}

function renderStream(project, hasBanner) {
  if (state.scenario === "loading") {
    return `
      <main class="stream-scroll ${hasBanner ? "has-banner" : ""}" aria-busy="true" aria-label="加载中">
        <div class="stream-inner">
          <div class="center-blank">
            <div class="skeleton-bar" style="width:42%"></div>
            <div class="skeleton-bar" style="width:76%"></div>
            <div class="skeleton-bar" style="width:58%"></div>
            <p>正在恢复本地 SQLite 项目上下文…</p>
          </div>
        </div>
      </main>
    `;
  }

  if (project.timeline.length === 0) {
    return `
      <main class="stream-scroll ${hasBanner ? "has-banner" : ""}" aria-label="空工作区">
        <div class="stream-inner">
          <div class="center-blank">
            <h2>${escapeHtml(project.name)}</h2>
            <p>${escapeHtml(project.lastOpenedNote)}</p>
            <div class="btn-row">
              <button type="button" class="btn btn-primary" data-action="open-settings" data-tab="members">配置项目成员</button>
              <button type="button" class="btn btn-soft" data-action="open-settings" data-tab="tasks">查看任务流程</button>
            </div>
          </div>
        </div>
      </main>
    `;
  }

  return `
    <main class="stream-scroll ${hasBanner ? "has-banner" : ""}" id="stream-scroll" aria-label="群聊主画布">
      <div class="stream-inner">
        ${project.timeline.map((item) => renderTimelineItem(project, item)).join("")}
      </div>
    </main>
  `;
}

function renderTimelineItem(project, item) {
  if (item.type === "system") {
    return `<div class="sys-whisper">${escapeHtml(item.text)} · ${escapeHtml(item.time)}</div>`;
  }

  if (item.type === "message") {
    if (item.sender === "user") {
      return `
        <article class="msg-user-wrap" aria-label="我的消息">
          <div class="msg-user-bubble">${escapeHtml(item.body)}</div>
          ${
            item.attachments?.length
              ? `<div class="attach-row">${item.attachments
                  .map((a) => `<span class="attach-pill">📎 ${escapeHtml(a.name)}</span>`)
                  .join("")}</div>`
              : ""
          }
        </article>
      `;
    }
    const role = roleById(project, item.roleId);
    const cap = role ? backendMeta(role.backend) : null;
    const st = role ? PROVIDER_STATUS_META[role.providerStatus] : null;
    return `
      <article class="msg-agent-wrap" aria-label="${escapeHtml(role?.name || "成员")}回复">
        <div class="msg-agent-meta">
          <span class="role-dot ${roleDotClass(role?.kind)}" aria-hidden="true"></span>
          <span class="msg-agent-name">${escapeHtml(role?.name || "未知成员")}</span>
          <span>${ROLE_KIND_LABELS[role?.kind] || ""}</span>
          <span>· ${escapeHtml(cap?.label || role?.backend || "")}${role?.model ? ` ${escapeHtml(role.model)}` : ""}${
      role?.effort ? `/${escapeHtml(role.effort)}` : ""
    }</span>
          ${st && role?.providerStatus !== "ready" ? `<span class="tag ${st.tone}">${st.label}</span>` : ""}
          ${role && role.runtimeEvidence !== "verified" ? `<span>· 运行时待验证</span>` : ""}
        </div>
        <div class="msg-agent-body">${escapeHtml(item.body)}</div>
      </article>
    `;
  }

  if (item.type === "card") {
    if (item.cardKind === "discussion") return renderDiscussionBlock(project, item);
    if (item.cardKind === "plan") return renderPlanBlock(project, item);
    if (item.cardKind === "round_lifecycle") return renderRoundBlock(project, item);
    if (item.cardKind === "interrupted_unknown") return renderUnknownBlock(project, item);
  }
  return "";
}

function renderDiscussionBlock(project, item) {
  const d = item.data;
  const names = d.participants.map((id) => roleById(project, id)?.name || id).join("、");
  const ro = isReadOnly(project);

  // Completed or cancelled discussions fold into a quiet 1-line bar
  if (d.state !== "running") {
    return `
      <details class="flow-fold">
        <summary>
          <span class="fold-summary-left">
            <span class="tag ${d.state === "completed" ? "ok" : "muted"}">${d.state === "completed" ? "讨论已收敛" : "已取消"}</span>
            <span>${escapeHtml(d.title)}（${escapeHtml(names)} · ${d.completedTurns}/${d.maxTurns} 轮 · 只读）</span>
          </span>
          <span class="flow-sub">展开</span>
        </summary>
        <div class="fold-body">
          <div class="flow-note">${escapeHtml(d.summary)}</div>
        </div>
      </details>
    `;
  }

  return `
    <article class="flow-focus" aria-label="进行中的有界讨论">
      <div class="flow-head">
        <h3 class="flow-title">${escapeHtml(d.title)}</h3>
        <span class="tag info">只读讨论中 ${d.completedTurns}/${d.maxTurns}</span>
      </div>
      <div class="flow-note">${escapeHtml(d.summary)}</div>
      <div class="btn-row">
        <button type="button" class="btn btn-primary" ${ro ? "disabled" : ""} data-action="advance-discussion" data-card-id="${item.id}">完成下一轮发言</button>
        <button type="button" class="btn btn-soft" ${ro ? "disabled" : ""} data-action="cancel-discussion" data-card-id="${item.id}">取消讨论</button>
      </div>
    </article>
  `;
}

function renderPlanBlock(project, item) {
  const p = item.data;
  const ro = isReadOnly(project);
  const disabled = ro || state.viewer !== "owner";

  // Expired or rejected or already-dispatched plans collapse quietly
  if (p.state === "expired" || p.state === "rejected" || (p.state === "approved" && p.dispatched)) {
    const label = p.state === "expired" ? "已失效" : p.state === "rejected" ? "已驳回" : "已派工";
    const tone = p.state === "rejected" ? "err" : p.state === "approved" ? "ok" : "muted";
    return `
      <details class="flow-fold">
        <summary>
          <span class="fold-summary-left">
            <span class="tag ${tone}">方案 v${p.version} · ${label}</span>
            <span>${escapeHtml(p.title)}</span>
          </span>
          <span class="flow-sub">展开</span>
        </summary>
        <div class="fold-body">
          <div class="flow-note">${escapeHtml(p.expiredReason || p.rejectReason || p.reviewNote || p.body)}</div>
          <div class="flow-sub mono">范围：${escapeHtml(p.paths.map((x) => `${x.path} (${x.op})`).join(", "))}</div>
        </div>
      </details>
    `;
  }

  const toneClass = p.state === "awaiting_user" ? "tone-warn" : p.state === "approved" ? "tone-ok" : "";
  const statusTag =
    p.state === "draft"
      ? '<span class="tag muted">草案 · 未审核</span>'
      : p.state === "awaiting_user"
      ? '<span class="tag warn">审核通过 · 待你确认</span>'
      : '<span class="tag ok">已确认 · 待派工</span>';

  return `
    <article class="flow-focus ${toneClass}" aria-label="方案 v${p.version}">
      <div class="flow-head">
        <div>
          <h3 class="flow-title">方案 v${p.version} · ${escapeHtml(p.title)}</h3>
          <div class="flow-sub">${p.paths.length} 个目标文件 · ${p.acceptance.length} 条验收条款 · 审核通过 ≠ 用户已确认</div>
        </div>
        ${statusTag}
      </div>

      ${p.reviewNote ? `<div class="flow-note"><strong>独立审核：</strong>${escapeHtml(p.reviewNote)}</div>` : `<div class="flow-note">${escapeHtml(p.body)}</div>`}

      <details class="sub-fold">
        <summary>查看改动文件与验收条款</summary>
        <ul class="clean-list" style="margin-top:8px;">
          ${p.paths
            .map(
              (f) => `<li class="clean-row"><span class="mono">${escapeHtml(f.path)}</span><span class="tag ${f.op === "add" ? "ok" : "info"}">${f.op === "add" ? "新增" : "修改"}</span></li>`
            )
            .join("")}
        </ul>
        <ul style="margin:8px 0 0;padding-left:18px;">
          ${p.acceptance.map((a) => `<li>${escapeHtml(a)}</li>`).join("")}
        </ul>
      </details>

      <div class="btn-row">
        ${
          p.state === "draft"
            ? `<button type="button" class="btn btn-primary" ${disabled ? "disabled" : ""} data-action="submit-plan-review" data-card-id="${item.id}">提交独立审核</button>`
            : ""
        }
        ${
          p.state === "awaiting_user"
            ? `
          <button type="button" class="btn btn-primary" ${disabled ? "disabled" : ""} data-action="approve-plan" data-card-id="${item.id}">确认批准 v${p.version}</button>
          <input type="text" class="ctrl" style="max-width:190px;height:32px;border-radius:999px;" placeholder="驳回原因（可选）" value="${escapeHtml(
            state.rejectReasonByPlan[item.id] || ""
          )}" data-action="plan-reject-input" data-card-id="${item.id}" ${disabled ? "disabled" : ""} />
          <button type="button" class="btn btn-danger-soft" ${disabled ? "disabled" : ""} data-action="reject-plan" data-card-id="${item.id}">驳回</button>
        `
            : ""
        }
        ${
          p.state === "approved" && !p.dispatched
            ? `<button type="button" class="btn btn-primary" ${disabled ? "disabled" : ""} data-action="freeze-dispatch-plan" data-card-id="${item.id}">冻结范围并派工实施（候选区）</button>`
            : ""
        }
      </div>
    </article>
  `;
}

function renderRoundBlock(project, item) {
  const r = item.data;
  const ro = isReadOnly(project);
  const disabled = ro || state.viewer !== "owner";

  // Historical failed round that already has a child retry folds quietly
  if (r.state === "failed" && r.hasChildRetry) {
    return `
      <details class="flow-fold">
        <summary>
          <span class="fold-summary-left">
            <span class="tag err">${escapeHtml(r.roundLabel)} · 验收未通过</span>
            <span>${escapeHtml(r.failureReason)}</span>
          </span>
          <span class="flow-sub">展开</span>
        </summary>
        <div class="fold-body">
          <ul class="clean-list">
            ${(r.checks || [])
              .map(
                (c) => `<li class="clean-row"><span>${escapeHtml(c.id)} ${escapeHtml(c.label)}</span><span class="tag ${c.status === "passed" ? "ok" : "err"}">${c.status === "passed" ? "通过" : "失败"}</span></li>`
              )
              .join("")}
          </ul>
        </div>
      </details>
    `;
  }

  const toneClass =
    r.state === "apply_conflict" || r.state === "failed"
      ? "tone-err"
      : r.state === "applied" || r.state === "verified"
      ? "tone-ok"
      : r.state === "unknown"
      ? "tone-warn"
      : "";

  const badgeMap = {
    running: ["info", "候选区实施中"],
    submitted: ["warn", "已提交 · 待独立验收"],
    failed: ["err", "独立验收未通过"],
    verified: ["ok", "验收通过 · 待回写"],
    apply_conflict: ["err", "回写冲突 · 未覆盖"],
    applied: ["ok", r.closureStatus === "complete" ? "已回写并关轮" : "已回写 · 待关轮"],
    unknown: ["warn", "状态未知"],
  };
  const [bTone, bLabel] = badgeMap[r.state] || ["muted", r.state];

  return `
    <article class="flow-focus ${toneClass}" aria-label="${escapeHtml(r.roundLabel)}">
      <div class="flow-head">
        <div>
          <h3 class="flow-title">${escapeHtml(r.taskId)} / ${escapeHtml(r.roundLabel)}${
    r.parentRoundLabel ? `（修正自 ${escapeHtml(r.parentRoundLabel)}）` : ""
  }</h3>
          <div class="flow-sub">写权限：${r.writePermission ? "候选区允许路径可写" : "已关闭（零写权限）"} · 队列 ${escapeHtml(r.queuePos)}</div>
        </div>
        <span class="tag ${bTone}">${bLabel}</span>
      </div>

      ${
        r.preservedItems?.length
          ? `<div class="flow-note"><strong>保留已通过项：</strong>${escapeHtml(r.preservedItems.join("、"))}；<strong>本轮修正：</strong>${escapeHtml(r.carriedIssue)}</div>`
          : ""
      }

      ${r.state === "submitted" ? `<div class="flow-note">${escapeHtml(r.submissionSummary)}</div>` : ""}
      ${r.state === "failed" ? `<div class="flow-note"><strong>裁决：</strong>${escapeHtml(r.failureReason)}</div>` : ""}

      ${
        r.state === "apply_conflict" && r.conflicts?.length
          ? `
        <div class="flow-note"><strong>验收通过 ≠ 已回写：</strong>目标文件在本地被手工修改，已拒绝覆盖。请解决冲突后再次显式确认回写。</div>
        <ul class="clean-list">
          ${r.conflicts
            .map(
              (c, idx) => `
            <li class="clean-row">
              <span><span class="mono">${escapeHtml(c.path)}</span> · ${escapeHtml(c.reason)}</span>
              ${
                c.resolved
                  ? '<span class="tag ok">已解决</span>'
                  : `<button type="button" class="btn btn-soft" ${disabled ? "disabled" : ""} data-action="resolve-conflict" data-card-id="${item.id}" data-conflict-idx="${idx}">模拟解决冲突</button>`
              }
            </li>
          `
            )
            .join("")}
        </ul>
      `
          : ""
      }

      ${
        r.state === "applied"
          ? `
        <div class="trio-row">
          <div class="trio-cell"><span class="trio-label">业务结果</span><span class="trio-val">已回写 ${r.appliedPaths?.length || 0} 个文件</span></div>
          <div class="trio-cell"><span class="trio-label">收尾状态</span><span class="trio-val">${
            r.closureStatus === "complete" ? "已关轮（零写权限）" : r.closureStatus === "blocked" ? "收尾受阻" : "待关轮"
          }</span></div>
          <div class="trio-cell"><span class="trio-label">清理状态</span><span class="trio-val">${r.cleanupStatus === "cleaned" ? "已清理" : "未清理（独立）"}</span></div>
        </div>
      `
          : ""
      }

      ${
        r.closureStatus === "complete" && r.summaryMarkdown
          ? `<details class="sub-fold" open><summary>唯一轮次摘要 v1（正文已校验）</summary><pre>${escapeHtml(r.summaryMarkdown)}</pre></details>`
          : ""
      }

      ${
        r.checks?.length
          ? `
        <details class="sub-fold" ${r.state === "failed" ? "open" : ""}>
          <summary>查看独立验收明细（${r.checks.filter((c) => c.status === "passed").length}/${r.checks.length} 通过）与变更文件</summary>
          <ul class="clean-list" style="margin-top:8px;">
            ${r.checks
              .map(
                (c) => `<li class="clean-row"><span>${escapeHtml(c.id)} ${escapeHtml(c.label)} · ${escapeHtml(c.detail)}</span><span class="tag ${
                  c.status === "passed" ? "ok" : "err"
                }">${c.status === "passed" ? "通过" : "失败"}</span></li>`
              )
              .join("")}
          </ul>
        </details>
      `
          : ""
      }

      <div class="btn-row">
        ${
          r.state === "running"
            ? `
          <button type="button" class="btn btn-primary" ${disabled ? "disabled" : ""} data-action="simulate-submit" data-card-id="${item.id}">模拟实施提交</button>
          <button type="button" class="btn btn-danger-soft" ${disabled ? "disabled" : ""} data-action="cancel-round-run" data-card-id="${item.id}">取消执行</button>
        `
            : ""
        }
        ${
          r.state === "submitted"
            ? `
          <button type="button" class="btn btn-primary" ${disabled ? "disabled" : ""} data-action="run-verify" data-card-id="${item.id}" data-outcome="pass">独立验收（模拟通过）</button>
          <button type="button" class="btn btn-soft" ${disabled ? "disabled" : ""} data-action="run-verify" data-card-id="${item.id}" data-outcome="fail">独立验收（模拟失败）</button>
        `
            : ""
        }
        ${
          r.state === "failed" && !r.hasChildRetry
            ? `<button type="button" class="btn btn-primary" ${disabled ? "disabled" : ""} data-action="start-retry-round" data-card-id="${item.id}">开启修正轮（保留已通过项）</button>`
            : ""
        }
        ${
          r.state === "verified"
            ? `<button type="button" class="btn btn-primary" ${disabled ? "disabled" : ""} data-action="confirm-apply" data-card-id="${item.id}">显式确认回写</button>`
            : ""
        }
        ${
          r.state === "apply_conflict"
            ? `<button type="button" class="btn btn-primary" ${
                disabled || r.conflicts.some((c) => !c.resolved) ? "disabled" : ""
              } data-action="confirm-apply" data-card-id="${item.id}">重新显式确认回写</button>`
            : ""
        }
        ${
          r.state === "applied" && r.closureStatus === "pending"
            ? `
          <button type="button" class="btn btn-primary" ${disabled ? "disabled" : ""} data-action="close-round" data-card-id="${item.id}">执行收尾关轮</button>
          <button type="button" class="btn btn-soft" ${disabled ? "disabled" : ""} data-action="simulate-closure-blocked" data-card-id="${item.id}">模拟收尾受阻</button>
        `
            : ""
        }
        ${
          r.closureStatus === "blocked"
            ? `<button type="button" class="btn btn-primary" ${disabled ? "disabled" : ""} data-action="recover-closure" data-card-id="${item.id}">恢复未完成收尾</button>`
            : ""
        }
        ${
          r.closureStatus === "complete"
            ? `<button type="button" class="btn btn-soft" ${disabled ? "disabled" : ""} data-action="start-next-task">进入下一任务（解除 T3 阻塞）</button>`
            : ""
        }
      </div>
    </article>
  `;
}

function renderUnknownBlock(project, item) {
  const u = item.data;
  const ro = isReadOnly(project);
  return `
    <article class="flow-focus tone-warn" aria-label="中断恢复提示">
      <div class="flow-head">
        <h3 class="flow-title">执行中断 · 状态未知（unknown）</h3>
        <span class="tag ${u.acknowledged ? "muted" : "warn"}">${u.acknowledged ? "已显式确认" : "不会自动重放"}</span>
      </div>
      <div class="flow-note">${escapeHtml(u.reason)}</div>
      <div class="btn-row">
        <button type="button" class="btn btn-primary" ${ro || u.acknowledged ? "disabled" : ""} data-action="ack-unknown-card" data-card-id="${item.id}">显式确认未知结果</button>
        <button type="button" class="btn btn-soft" data-action="open-settings" data-tab="queue">查看执行队列</button>
      </div>
    </article>
  `;
}

// ==================== FLOATING PILL COMPOSER ====================

function renderFloatingComposer(project) {
  const draft = currentDraft();
  const ro = isReadOnly(project);

  const showMeta = draft.intent === "plan" || draft.mentions.length > 0;
  const metaText =
    draft.intent === "plan"
      ? "当前模式：形成方案草案（只读，需审核与确认后才派工）"
      : draft.mentions.length === 2
      ? "已 @ 2 位成员：将发起有界只读讨论（沿用各自模型与档位）"
      : draft.mentions.length === 1
      ? "沿用所选成员的模型与推理档位 · 聊天发言不触发写入"
      : "";

  return `
    <section class="float-bottom-wrap" aria-label="悬浮输入框">
      ${
        showMeta
          ? `<div class="composer-meta-bar"><span>${metaText}</span>${
              draft.intent === "plan" ? `<button type="button" class="btn btn-ghost" style="height:22px;" data-action="set-intent" data-intent="discuss">切回讨论</button>` : ""
            }</div>`
          : ""
      }
      <div class="composer-pill">
        ${state.mentionOpen ? renderMentionPopover(project) : ""}
        ${state.plusMenuOpen ? renderPlusPopover(draft) : ""}

        ${
          draft.mentions.length > 0 || draft.attachments.length > 0
            ? `
          <div class="composer-chips">
            ${draft.mentions
              .map((id) => {
                const r = roleById(project, id);
                if (!r) return "";
                const cap = backendMeta(r.backend);
                return `<span class="inline-chip">@${escapeHtml(r.name)} · ${escapeHtml(cap?.label || r.backend)}<button type="button" aria-label="移除 @${escapeHtml(r.name)}" data-action="remove-mention" data-role-id="${r.id}">×</button></span>`;
              })
              .join("")}
            ${draft.attachments
              .map(
                (a, idx) =>
                  `<span class="attach-pill">📎 ${escapeHtml(a.name)} <button type="button" style="border:0;background:transparent;" data-action="remove-attachment" data-idx="${idx}">×</button></span>`
              )
              .join("")}
          </div>
        `
            : ""
        }

        <div class="composer-main-row">
          <button type="button" class="icon-circle" ${ro ? "disabled" : ""} data-action="toggle-plus-menu" aria-label="添加附件或切换方案模式" title="附件 / 方案草案">＋</button>
          <button type="button" class="icon-circle" ${ro ? "disabled" : ""} data-action="toggle-mention-menu" aria-label="@ 提及成员" title="@ 提及 1–2 位成员">@</button>
          <textarea
            id="composer-input"
            class="composer-input"
            rows="1"
            aria-label="输入消息"
            placeholder="${
              ro
                ? "只读模式，禁止发送或写入"
                : draft.intent === "plan"
                ? "描述方案目标与范围，生成方案草案…"
                : "输入需求或 @ 提及成员（只读讨论）…"
            }"
            ${ro ? "disabled" : ""}
          >${escapeHtml(draft.body)}</textarea>
          <button type="button" class="send-circle" ${ro ? "disabled" : ""} data-action="send-message" aria-label="发送消息" title="发送 (Enter)">↑</button>
        </div>
      </div>
    </section>
  `;
}

function renderPlusPopover(draft) {
  return `
    <div class="float-popover" role="menu" aria-label="输入扩展动作" style="width:240px;">
      <button type="button" class="popover-item" role="menuitem" data-action="mock-attach">
        <span class="popover-item-top">📎 添加附件（模拟）</span>
        <span class="popover-item-sub">挂载参考文件或截图</span>
      </button>
      <button type="button" class="popover-item" role="menuitem" data-action="set-intent" data-intent="${draft.intent === "plan" ? "discuss" : "plan"}">
        <span class="popover-item-top">${draft.intent === "plan" ? "💬 切回只读讨论" : "📝 切换为「形成方案草案」"}</span>
        <span class="popover-item-sub">方案草案须经独立审核与你确认</span>
      </button>
    </div>
  `;
}

function renderMentionPopover(project) {
  return `
    <div class="float-popover" role="listbox" aria-label="选择 @ 提及成员">
      <div class="popover-head">选择 1–2 位成员（沿用各自模型与档位，不触发写入）</div>
      ${
        project.roles.length === 0
          ? '<div style="padding:8px 10px;font-size:12px;color:var(--ink-muted);">请先在群设置添加成员</div>'
          : project.roles
              .map((r, idx) => {
                const cap = backendMeta(r.backend);
                const st = PROVIDER_STATUS_META[r.providerStatus] || { label: "未知", tone: "muted" };
                const picked = currentDraft().mentions.includes(r.id);
                return `
                  <button type="button" role="option" aria-selected="${idx === state.mentionActiveIdx}" class="popover-item ${
                  idx === state.mentionActiveIdx ? "active" : ""
                }" data-action="pick-mention" data-role-id="${r.id}">
                    <div class="popover-item-top">
                      <span>@${escapeHtml(r.name)} · ${ROLE_KIND_LABELS[r.kind] || r.kind} ${picked ? "✓" : ""}</span>
                      <span class="tag ${st.tone === "neutral" ? "muted" : st.tone}">${st.label}</span>
                    </div>
                    <div class="popover-item-sub">${escapeHtml(cap?.label || r.backend)} · ${escapeHtml(r.model || "未配置")}${
                  r.effort ? ` / ${escapeHtml(r.effort)}` : ""
                }</div>
                  </button>
                `;
              })
              .join("")
      }
    </div>
  `;
}

// ==================== SETTINGS FLOATING PANEL ====================

function renderSettingsDrawer(project) {
  const unknownCount = project.queue.filter((j) => j.state === "interrupted_unknown" && !j.unknownAcknowledged).length;
  return `
    <div class="drawer-backdrop" data-action="close-settings-backdrop">
      <aside class="settings-panel" role="dialog" aria-modal="true" aria-label="项目群设置">
        <header class="settings-head">
          <div>
            <h2>群设置</h2>
            <div class="flow-sub mono">${escapeHtml(project.rootPath)}</div>
          </div>
          <button type="button" class="btn btn-soft" id="btn-close-settings" data-action="close-settings">关闭 (Esc)</button>
        </header>

        <nav class="settings-tabs" role="tablist" aria-label="群设置分区">
          ${[
            ["members", "成员与协作", 0],
            ["tasks", "任务流程", 0],
            ["queue", "执行与恢复", unknownCount],
            ["storage", "备份与空间", 0],
          ]
            .map(
              ([id, label, badge]) => `
            <button type="button" role="tab" aria-selected="${state.settingsTab === id}" class="stab ${
                state.settingsTab === id ? "active" : ""
              }" data-action="switch-settings-tab" data-tab="${id}">
              ${label} ${badge > 0 ? `<span class="tag err">${badge}</span>` : ""}
            </button>
          `
            )
            .join("")}
        </nav>

        <div class="settings-body">
          ${state.settingsTab === "members" ? renderMembersTab(project) : ""}
          ${state.settingsTab === "tasks" ? renderTasksTab(project) : ""}
          ${state.settingsTab === "queue" ? renderQueueTab(project) : ""}
          ${state.settingsTab === "storage" ? renderStorageTab(project) : ""}
        </div>
      </aside>
    </div>
  `;
}

function renderMembersTab(project) {
  const ro = isReadOnly(project);
  return `
    <section class="soft-card">
      <h3>成员与接入配置</h3>
      <div class="flow-sub">Agent 接入与共创角色分离；同 Agent 承担多角色时保持独立会话。仅展示后端实际支持的模型与档位，无回执时标「待验证/未知」。</div>
      ${project.roles
        .map((r) => {
          const cap = backendMeta(r.backend);
          const st = PROVIDER_STATUS_META[r.providerStatus] || { label: "未知", tone: "muted" };
          const isEditing = state.editingRoleId === r.id;
          return `
            <div class="clean-row" style="flex-direction:column;align-items:stretch;padding:12px;">
              <div class="flow-head">
                <div>
                  <strong>${escapeHtml(r.name)}</strong>
                  <span class="tag muted" style="margin-left:6px;">${ROLE_KIND_LABELS[r.kind] || r.kind}</span>
                  <span class="tag ${st.tone === "neutral" ? "muted" : st.tone}" style="margin-left:4px;">${st.label}</span>
                  ${!r.configValid ? '<span class="tag err" style="margin-left:4px;">配置失效</span>' : ""}
                </div>
                ${!ro && !isEditing ? `<button type="button" class="btn btn-soft" data-action="edit-role" data-role-id="${r.id}">编辑</button>` : ""}
              </div>
              <div class="flow-sub">
                ${escapeHtml(cap?.fullLabel || "未连接")} · 模型 ${escapeHtml(r.model || "未指定")}${r.effort ? ` / ${escapeHtml(r.effort)}` : ""}
                · 运行时：${r.runtimeEvidence === "verified" ? "已证实" : r.runtimeEvidence === "unverified" ? "待验证" : "未知"}
                · 会话：${r.session ? `${escapeHtml(r.session.id)} (${r.session.status === "active" ? "活跃" : "已关闭"})` : "无"}
              </div>
              ${
                r.session?.status === "active" && !ro
                  ? `<div class="btn-row"><button type="button" class="btn btn-ghost" data-action="close-role-session" data-role-id="${r.id}">结束独立会话</button></div>`
                  : ""
              }
              ${isEditing ? renderRoleEditor(r) : ""}
            </div>
          `;
        })
        .join("")}
      <div class="flow-sub">其他接入：agy（未在 PATH 发现 agy.exe）；OpenAI API / DeepSeek API 已暂缓，当前未启用。</div>
    </section>

    <section class="soft-card">
      <h3>协作角色组合（讨论方允许缺席）</h3>
      <div class="field-grid">
        <label class="field-label">实施角色
          <select class="ctrl" ${ro ? "disabled" : ""} id="cfg-impl-role">
            ${project.roles
              .filter((r) => r.kind === "implementation")
              .map((r) => `<option value="${r.id}" ${project.collaborationConfig.implementationRoleId === r.id ? "selected" : ""}>${escapeHtml(r.name)}</option>`)
              .join("")}
          </select>
        </label>
        <label class="field-label">独立审核角色
          <select class="ctrl" ${ro ? "disabled" : ""} id="cfg-rev-role">
            <option value="">未选择</option>
            ${project.roles
              .filter((r) => r.kind === "review")
              .map((r) => `<option value="${r.id}" ${project.collaborationConfig.reviewRoleId === r.id ? "selected" : ""}>${escapeHtml(r.name)}</option>`)
              .join("")}
          </select>
        </label>
        <label class="field-label">讨论角色（可选）
          <select class="ctrl" ${ro ? "disabled" : ""} id="cfg-disc-role">
            <option value="">缺席</option>
            ${project.roles
              .filter((r) => r.kind === "discussion")
              .map((r) => `<option value="${r.id}" ${project.collaborationConfig.discussionRoleId === r.id ? "selected" : ""}>${escapeHtml(r.name)}</option>`)
              .join("")}
          </select>
        </label>
      </div>
      <div class="btn-row">
        <button type="button" class="btn btn-primary" ${ro ? "disabled" : ""} data-action="save-collab-config">保存组合</button>
        <button type="button" class="btn btn-soft" ${ro ? "disabled" : ""} data-action="check-codex">复检 Codex 连接</button>
      </div>
    </section>
  `;
}

function renderRoleEditor(role) {
  const cap = backendMeta(role.backend) || BACKEND_CAPABILITIES[0];
  const models = cap?.models || [];
  const selectedModel = models.find((m) => m.id === role.model) || models[0];
  const efforts = selectedModel?.efforts || [];
  return `
    <div class="soft-card" style="background:#f3f4f6;">
      <div class="field-grid">
        <label class="field-label">Agent
          <select class="ctrl" id="edit-role-backend" data-action="preview-role-backend" data-role-id="${role.id}">
            <option value="none" ${role.backend === "none" ? "selected" : ""}>未连接</option>
            ${BACKEND_CAPABILITIES.map(
              (b) => `<option value="${b.id}" ${role.backend === b.id ? "selected" : ""} ${!b.available ? "disabled" : ""}>${escapeHtml(b.fullLabel)}</option>`
            ).join("")}
          </select>
        </label>
        <label class="field-label">模型
          <select class="ctrl" id="edit-role-model" ${models.length === 0 ? "disabled" : ""}>
            ${models.length === 0 ? '<option value="">无可用模型</option>' : models.map((m) => `<option value="${m.id}" ${role.model === m.id ? "selected" : ""}>${escapeHtml(m.id)}</option>`).join("")}
          </select>
        </label>
        <label class="field-label">推理档位
          <select class="ctrl" id="edit-role-effort" ${efforts.length === 0 ? "disabled" : ""}>
            ${efforts.length === 0 ? '<option value="">默认</option>' : efforts.map((e) => `<option value="${e}" ${role.effort === e ? "selected" : ""}>${escapeHtml(e)}</option>`).join("")}
          </select>
        </label>
      </div>
      <div class="btn-row">
        <button type="button" class="btn btn-primary" data-action="save-role-edit" data-role-id="${role.id}">保存</button>
        <button type="button" class="btn btn-soft" data-action="cancel-role-edit">取消</button>
      </div>
    </div>
  `;
}

function renderTasksTab(project) {
  const tasks = project.tasks;
  const ro = isReadOnly(project);
  const selectedTask = tasks.find((t) => t.id === state.selectedTaskId) || tasks[0] || null;
  const selectedRound =
    selectedTask?.rounds.find((r) => r.id === state.selectedRoundId) || selectedTask?.rounds[selectedTask.rounds.length - 1] || null;

  return `
    <section class="soft-card">
      <div class="flow-head">
        <h3>任务主干与实际进度</h3>
        <div class="btn-row">
          <span class="tag ok">已验收 ${tasks.filter((t) => t.state === "verified").length}</span>
          <span class="tag info">进行中 ${tasks.filter((t) => t.state === "in_progress").length}</span>
          <span class="tag err">阻塞 ${tasks.filter((t) => t.state === "blocked").length}</span>
          <span class="tag muted">草稿 ${tasks.filter((t) => t.state === "draft").length}</span>
        </div>
      </div>
      ${
        tasks.length === 0
          ? '<div class="flow-sub">暂无任务</div>'
          : `
        <div class="spine-scroll">
          <div class="spine-row">
            ${tasks
              .map((t, idx) => {
                const isSel = selectedTask && t.id === selectedTask.id;
                const tone = t.state === "verified" ? "ok" : t.state === "blocked" ? "err" : t.state === "in_progress" ? "info" : "muted";
                const label = t.state === "verified" ? "已验收" : t.state === "blocked" ? "阻塞" : t.state === "in_progress" ? "当前" : "草稿";
                return `
                  ${idx > 0 && t.dependsOn.length ? '<div class="spine-arrow">→</div>' : ""}
                  <button type="button" class="spine-node ${isSel ? "selected" : ""}" data-action="select-task" data-task-id="${t.id}">
                    <div class="flow-head"><strong class="mono">${escapeHtml(t.id)}</strong><span class="tag ${tone}">${label}</span></div>
                    <div style="font-size:13px;font-weight:600;">${escapeHtml(t.title)}</div>
                    <div class="flow-sub">${t.dependsOn.length ? `前置 ${escapeHtml(t.dependsOn.join(","))}` : "无前置"} · ${t.rounds.length} 轮</div>
                  </button>
                `;
              })
              .join("")}
          </div>
        </div>
      `
      }
    </section>

    ${
      selectedTask
        ? `
      <section class="soft-card">
        <div class="flow-head">
          <div>
            <h3>${escapeHtml(selectedTask.id)} · ${escapeHtml(selectedTask.title)}</h3>
            ${selectedTask.blockedReason ? `<div class="flow-sub" style="color:var(--err-ink);">阻塞：${escapeHtml(selectedTask.blockedReason)}</div>` : ""}
          </div>
          ${!ro && selectedTask.state !== "blocked" ? `<button type="button" class="btn btn-soft" data-action="create-round" data-task-id="${selectedTask.id}">+ 新建 round</button>` : ""}
        </div>
        <div class="task-split">
          <div style="display:flex;flex-direction:column;gap:6px;">
            ${
              selectedTask.rounds.length === 0
                ? '<div class="flow-sub">暂无 round 分支</div>'
                : selectedTask.rounds
                    .map((r) => {
                      const active = selectedRound && r.id === selectedRound.id;
                      const vTone = r.verdict === "verified" ? "ok" : r.verdict === "failed" ? "err" : "muted";
                      return `
                        <button type="button" class="round-btn ${active ? "active" : ""}" data-action="select-round" data-round-id="${r.id}">
                          <div class="flow-head"><strong>${escapeHtml(r.label)}</strong><span class="tag ${vTone}">${
                        r.verdict === "verified" ? "通过" : r.verdict === "failed" ? "失败" : "待裁决"
                      }</span></div>
                          <span class="flow-sub">${escapeHtml(r.title)}</span>
                        </button>
                      `;
                    })
                    .join("")
            }
          </div>
          <div class="clean-row" style="flex-direction:column;align-items:stretch;padding:12px;">
            ${
              !selectedRound
                ? '<div class="flow-sub">选择一个 round 查看裁决与按需摘要</div>'
                : `
                  <strong>${escapeHtml(selectedRound.label)} · ${escapeHtml(selectedRound.title)}</strong>
                  <div class="flow-sub">正式裁决（独立于 Run）：${
                    selectedRound.verdict === "verified" ? "独立验收通过" : selectedRound.verdict === "failed" ? "验收未通过" : "未裁决"
                  } · 业务/收尾/清理：${escapeHtml(selectedRound.businessState)} / ${escapeHtml(selectedRound.closureStatus)} / ${escapeHtml(selectedRound.cleanupStatus)}</div>
                  ${
                    selectedRound.summaryRef.status === "available"
                      ? state.loadedSummaries[selectedRound.id]
                        ? `<details class="sub-fold" open><summary>唯一轮次摘要 v${selectedRound.summaryRef.version}（正文已校验）</summary><pre>${escapeHtml(
                            selectedRound.summaryRef.markdown
                          )}</pre></details>`
                        : `<div class="btn-row"><button type="button" class="btn btn-soft" data-action="load-round-summary" data-round-id="${selectedRound.id}">按需读取并校验摘要</button></div>`
                      : `<div class="flow-sub">摘要状态（missing）：${escapeHtml(selectedRound.summaryRef.reason || "尚未关轮")}</div>`
                  }
                `
            }
          </div>
        </div>
      </section>
    `
        : ""
    }

    <section class="soft-card">
      <h3>新建草稿任务</h3>
      <div class="field-grid">
        <input type="text" class="ctrl" id="new-task-title" placeholder="任务名称" ${ro ? "disabled" : ""} />
        <select class="ctrl" id="new-task-dep" ${ro ? "disabled" : ""}>
          <option value="">无前置依赖</option>
          ${tasks.map((t) => `<option value="${t.id}">前置：${escapeHtml(t.id)} · ${escapeHtml(t.title)}</option>`).join("")}
        </select>
      </div>
      <div class="btn-row"><button type="button" class="btn btn-primary" ${ro ? "disabled" : ""} data-action="create-task">创建任务</button></div>
    </section>
  `;
}

function renderQueueTab(project) {
  const ro = isReadOnly(project);
  const hasQueued = project.queue.some((j) => j.state === "queued");
  return `
    <section class="soft-card">
      <div class="flow-head">
        <div>
          <h3>串行执行队列（FIFO · 显式启动）</h3>
          <div class="flow-sub">中断后状态标为 unknown，绝不自动重放。</div>
        </div>
        <button type="button" class="btn btn-primary" ${ro || !hasQueued ? "disabled" : ""} data-action="start-next-queue">执行下一项</button>
      </div>
      <ul class="clean-list">
        ${project.queue
          .map(
            (j) => `
          <li class="clean-row">
            <div>
              <strong>#${j.sequence} · ${escapeHtml(j.taskId)}/${escapeHtml(j.roundId)}</strong>
              <span class="tag ${j.state === "succeeded" ? "ok" : j.state === "interrupted_unknown" ? "err" : j.state === "running" ? "info" : "muted"}" style="margin-left:6px;">${escapeHtml(
              j.state
            )}</span>
              <div class="flow-sub">${escapeHtml(j.note)}</div>
            </div>
            <div class="btn-row">
              ${j.runId ? `<button type="button" class="btn btn-soft" data-action="view-run-log" data-run-id="${j.runId}">日志</button>` : ""}
              ${
                j.state === "queued" || j.state === "running"
                  ? `<button type="button" class="btn btn-danger-soft" ${ro ? "disabled" : ""} data-action="cancel-queue-job" data-job-id="${j.id}">取消</button>`
                  : ""
              }
              ${
                j.state === "interrupted_unknown" && !j.unknownAcknowledged
                  ? `<button type="button" class="btn btn-primary" ${ro ? "disabled" : ""} data-action="ack-queue-job" data-job-id="${j.id}">确认未知结果</button>`
                  : ""
              }
            </div>
          </li>
        `
          )
          .join("")}
      </ul>
      ${
        state.selectedRunLogId
          ? `<details class="sub-fold" open><summary>日志：${escapeHtml(state.selectedRunLogId)}</summary><pre>[21:44:02] 启动受控执行\n[21:44:08] 退出码 0（Run 终态独立于正式审核裁决）</pre></details>`
          : ""
      }
    </section>
  `;
}

function renderStorageTab(project) {
  const ro = isReadOnly(project);
  const bk = project.backup;
  const sp = project.space;

  return `
    <div class="btn-row">
      <button type="button" class="soft-chip ${state.storageSubtab === "backup" ? "active" : ""}" data-action="switch-storage-subtab" data-subtab="backup">备份与只读恢复</button>
      <button type="button" class="soft-chip ${state.storageSubtab === "space" ? "active" : ""}" data-action="switch-storage-subtab" data-subtab="space">空间统计与清理预览</button>
    </div>

    ${
      state.storageSubtab === "backup"
        ? `
      <section class="soft-card">
        <h3>项目备份与校验</h3>
        <div class="flow-note">${escapeHtml(bk.statusNote)}</div>
        <details class="sub-fold">
          <summary>高级定位与 Manifest 哈希</summary>
          <div class="mono" style="margin-top:6px;">path: ${escapeHtml(bk.backupPath || "无")}<br/>sha256: ${escapeHtml(bk.manifestHash || "无")}</div>
        </details>
        <div class="btn-row">
          <button type="button" class="btn btn-primary" ${ro ? "disabled" : ""} data-action="mock-create-backup">创建备份（模拟）</button>
          <button type="button" class="btn btn-soft" data-action="mock-verify-backup">校验备份完整性</button>
        </div>
      </section>
      <section class="soft-card">
        <h3>恢复到独立只读副本</h3>
        <input type="text" class="ctrl" value="${escapeHtml(bk.restoreTarget)}" ${ro ? "disabled" : ""} id="bk-restore-target" aria-label="恢复目标目录" />
        ${bk.restoreNote ? `<div class="flow-note">${escapeHtml(bk.restoreNote)}</div>` : ""}
        <div class="btn-row">
          <button type="button" class="btn btn-soft" ${ro ? "disabled" : ""} data-action="mock-create-restore">恢复到新目录</button>
          <button type="button" class="btn btn-primary" ${ro ? "disabled" : ""} data-action="open-restored-copy">打开恢复副本（只读）</button>
          ${ro ? `<button type="button" class="btn btn-soft" data-action="return-original">返回原工作区</button>` : ""}
        </div>
      </section>
    `
        : `
      <section class="soft-card">
        <h3>空间统计与引用保护</h3>
        <div class="trio-row">
          <div class="trio-cell"><span class="trio-label">已登记逻辑字节</span><span class="trio-val">${formatBytes(sp.totals.registeredBytes)}</span></div>
          <div class="trio-cell"><span class="trio-label">活跃引用字节</span><span class="trio-val">${formatBytes(sp.totals.referencedBytes)}</span></div>
          <div class="trio-cell"><span class="trio-label">物理磁盘占用</span><span class="trio-val">${formatBytes(sp.totals.allocatedBytes)}</span></div>
        </div>
        <ul class="clean-list">
          ${sp.entries
            .map((e) => {
              const activeCons = e.consumers.filter((c) => c.state === "active");
              const cleaned = e.presence === "cleaned";
              return `
                <li class="clean-row" style="align-items:flex-start;">
                  <div style="flex:1;min-width:200px;">
                    <label style="display:flex;align-items:center;gap:8px;font-weight:600;cursor:pointer;">
                      <input type="checkbox" ${e.selected ? "checked" : ""} ${ro || cleaned || activeCons.length ? "disabled" : ""} data-action="toggle-space-entry" data-entry-id="${e.id}" />
                      <span class="mono">${escapeHtml(e.path)}</span>
                    </label>
                    <div class="flow-sub">${escapeHtml(e.kind)} · ${formatBytes(e.bytes)} · ${cleaned ? "已清理" : escapeHtml(e.note)}</div>
                    ${activeCons
                      .map(
                        (c) => `<div class="flow-sub" style="color:var(--warn-ink);margin-top:4px;">引用阻断：${escapeHtml(c.reason)} <button type="button" class="btn btn-soft" style="height:24px;margin-left:6px;" ${ro ? "disabled" : ""} data-action="release-consumer" data-entry-id="${e.id}" data-consumer-id="${c.id}">释放引用</button></div>`
                      )
                      .join("")}
                  </div>
                  <span class="tag ${cleaned ? "ok" : activeCons.length ? "warn" : "muted"}">${cleaned ? "已清理" : activeCons.length ? "受引用保护" : "可预览"}</span>
                </li>
              `;
            })
            .join("")}
        </ul>
        <div class="btn-row">
          <button type="button" class="btn btn-primary" ${
            ro || !sp.entries.some((e) => e.selected && e.presence !== "cleaned") ? "disabled" : ""
          } data-action="preview-cleanup">生成清理预览计划</button>
        </div>
        ${
          sp.cleanupPlan
            ? `
          <div class="flow-focus tone-warn" role="region" aria-label="清理预览">
            <div class="flow-note"><strong>清理预览（尚未删除）：</strong>已选 ${sp.cleanupPlan.targets.length} 项，预计释放逻辑空间 ${formatBytes(
                sp.cleanupPlan.reclaimableBytes
              )}（物理释放量：未测量）。</div>
            <div class="btn-row">
              <button type="button" class="btn btn-danger" ${ro ? "disabled" : ""} data-action="execute-cleanup">确认清理（模拟）</button>
              <button type="button" class="btn btn-soft" data-action="cancel-cleanup">取消清理</button>
            </div>
          </div>
        `
            : ""
        }
        ${sp.cleanupResult ? `<div class="flow-note" role="status">${escapeHtml(sp.cleanupResult)}</div>` : ""}
      </section>
    `
    }
  `;
}

function renderModal() {
  const root = document.getElementById("modal-root");
  if (!state.modal) {
    root.innerHTML = "";
    return;
  }
  root.innerHTML = `
    <div class="modal-backdrop" data-action="close-modal">
      <div class="modal-card" role="dialog" aria-modal="true" aria-label="打开或新建项目">
        <h3 style="margin:0;">打开或新建本地项目（模拟）</h3>
        <div class="flow-sub">重开已初始化项目会自动幂等恢复历史上下文，不重复初始化。</div>
        <label class="field-label">项目目录<input type="text" class="ctrl" id="modal-proj-path" value="D:/Projects/personal-ledger" /></label>
        <label class="field-label">项目名称<input type="text" class="ctrl" id="modal-proj-name" value="个人记账工具重构" /></label>
        <div class="btn-row" style="justify-content:flex-end;">
          <button type="button" class="btn btn-soft" data-action="close-modal">取消</button>
          <button type="button" class="btn btn-primary" data-action="confirm-open-project">幂等打开</button>
        </div>
      </div>
    </div>
  `;
}

// ==================== EVENTS ====================

function bindDynamicEvents() {
  const ta = document.getElementById("composer-input");
  if (!ta) return;

  ta.addEventListener("input", (e) => {
    const draft = currentDraft();
    draft.body = e.target.value;
    if (draft.body.endsWith("@")) {
      state.mentionOpen = true;
      state.plusMenuOpen = false;
      state.mentionActiveIdx = 0;
      render();
      const next = document.getElementById("composer-input");
      if (next) {
        next.focus();
        next.setSelectionRange(next.value.length, next.value.length);
      }
    }
  });

  ta.addEventListener("keydown", (e) => {
    const project = currentProject();
    if (state.mentionOpen) {
      const len = project.roles.length;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        state.mentionActiveIdx = len ? (state.mentionActiveIdx + 1) % len : 0;
        render();
        document.getElementById("composer-input")?.focus();
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        state.mentionActiveIdx = len ? (state.mentionActiveIdx - 1 + len) % len : 0;
        render();
        document.getElementById("composer-input")?.focus();
      } else if (e.key === "Enter") {
        e.preventDefault();
        const role = project.roles[state.mentionActiveIdx];
        if (role) pickMention(role.id);
      } else if (e.key === "Escape") {
        e.preventDefault();
        state.mentionOpen = false;
        render();
        document.getElementById("composer-input")?.focus();
      }
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });
}

function pickMention(roleId) {
  const project = currentProject();
  const draft = currentDraft();
  const role = roleById(project, roleId);
  if (!role) return;
  if (draft.mentions.includes(roleId)) {
    state.mentionOpen = false;
    render();
    document.getElementById("composer-input")?.focus();
    return;
  }
  if (draft.mentions.length >= 2) {
    state.mentionOpen = false;
    showToast("最多 @ 提及 2 位成员进行有界讨论");
    render();
    return;
  }
  draft.mentions.push(roleId);
  draft.body = draft.body.endsWith("@")
    ? `${draft.body}${role.name} `
    : `${draft.body}${draft.body && !draft.body.endsWith(" ") ? " " : ""}@${role.name} `;
  state.mentionOpen = false;
  render();
  const ta = document.getElementById("composer-input");
  if (ta) {
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
}

function sendMessage() {
  const project = currentProject();
  if (isReadOnly(project)) return;
  const draft = currentDraft();
  const body = draft.body.trim();
  if (!body && draft.attachments.length === 0) {
    showToast("请输入消息内容");
    return;
  }
  const time = nowTime();
  project.timeline.push({
    id: `msg-u-${Date.now()}`,
    type: "message",
    sender: "user",
    body: body || "（发送了附件）",
    mentions: [...draft.mentions],
    attachments: [...draft.attachments],
    time,
  });

  if (draft.intent === "plan") {
    project.timeline.push({
      id: `card-plan-new-${Date.now()}`,
      type: "card",
      cardKind: "plan",
      time,
      data: {
        id: `plan-new-${Date.now()}`,
        planId: "plan-t3",
        version: 3,
        title: `新方案草案：${body.slice(0, 22)}`,
        state: "draft",
        reviewNote: null,
        body,
        paths: [{ path: "src/export/csv.ts", op: "add" }],
        acceptance: ["A1: 导出 UTF-8 CSV", "A2: 对账总额一致"],
        fingerprint: "d42e108c99a1",
        dispatched: false,
      },
    });
    showToast("已生成只读方案草案");
  } else if (draft.mentions.length === 2) {
    const [r1, r2] = draft.mentions;
    const role1 = roleById(project, r1);
    const role2 = roleById(project, r2);
    project.timeline.push({
      id: `card-disc-${Date.now()}`,
      type: "card",
      cardKind: "discussion",
      time,
      data: {
        id: `disc-${Date.now()}`,
        title: `有界只读讨论：${body.replace(/@\S+\s*/g, "").slice(0, 24) || "方案对齐"}`,
        participants: [r1, r2],
        maxTurns: 2,
        completedTurns: 1,
        state: "running",
        readOnly: true,
        summary: `${role1?.name} 已完成第 1 轮只读分析，正等待 ${role2?.name} 补充意见。`,
      },
    });
    showToast("已发起 2 人有界只读讨论");
  } else {
    const target = roleById(project, draft.mentions[0]) || project.roles[0];
    if (target) {
      project.timeline.push({
        id: `msg-a-${Date.now()}`,
        type: "message",
        sender: "agent",
        roleId: target.id,
        body: `收到（模拟只读回复，沿用 ${target.model || "默认"}${target.effort ? `/${target.effort}` : ""}）。确认改动范围后，可点左下角「＋」切换为「形成方案草案」提交独立审核。`,
        time,
      });
    }
  }

  draft.body = "";
  draft.mentions = [];
  draft.attachments = [];
  draft.intent = "discuss";
  state.mentionOpen = false;
  state.plusMenuOpen = false;
  render();
  const scroller = document.getElementById("stream-scroll");
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;
  const action = btn.dataset.action;
  const project = currentProject();

  if (action === "toggle-nav") {
    state.navOpen = !state.navOpen;
    state.mentionOpen = false;
    state.plusMenuOpen = false;
    render();
    return;
  }
  if (action === "close-nav") {
    state.navOpen = false;
    render();
    return;
  }
  if (action === "switch-project") {
    state.activeProjectId = btn.dataset.projectId;
    state.scenario = state.activeProjectId === "proj-empty" ? "empty" : "normal";
    state.navOpen = false;
    const p = currentProject();
    state.selectedTaskId = p.tasks[0]?.id || "";
    state.selectedRoundId = p.tasks[0]?.rounds[0]?.id || "";
    showToast(`已切换：${p.name}`);
    render();
    return;
  }
  if (action === "set-scenario") {
    applyScenario(btn.dataset.scenario);
    return;
  }
  if (action === "open-settings") {
    state.lastOpenerId = btn.id || "btn-open-settings";
    state.settingsOpen = true;
    state.navOpen = false;
    if (btn.dataset.tab) state.settingsTab = btn.dataset.tab;
    render();
    document.getElementById("btn-close-settings")?.focus();
    return;
  }
  if (action === "close-settings" || (action === "close-settings-backdrop" && e.target === btn)) {
    state.settingsOpen = false;
    state.editingRoleId = null;
    render();
    document.getElementById(state.lastOpenerId || "btn-open-settings")?.focus();
    return;
  }
  if (action === "switch-settings-tab") {
    state.settingsTab = btn.dataset.tab;
    render();
    return;
  }
  if (action === "switch-storage-subtab") {
    state.storageSubtab = btn.dataset.subtab;
    render();
    return;
  }
  if (action === "reset-viewer") {
    state.viewer = "owner";
    render();
    return;
  }
  if (action === "toggle-plus-menu") {
    state.plusMenuOpen = !state.plusMenuOpen;
    state.mentionOpen = false;
    render();
    return;
  }
  if (action === "toggle-mention-menu") {
    state.mentionOpen = !state.mentionOpen;
    state.plusMenuOpen = false;
    state.mentionActiveIdx = 0;
    render();
    return;
  }
  if (action === "set-intent") {
    currentDraft().intent = btn.dataset.intent;
    state.plusMenuOpen = false;
    render();
    return;
  }
  if (action === "pick-mention") {
    pickMention(btn.dataset.roleId);
    return;
  }
  if (action === "remove-mention") {
    currentDraft().mentions = currentDraft().mentions.filter((id) => id !== btn.dataset.roleId);
    render();
    return;
  }
  if (action === "mock-attach") {
    const d = currentDraft();
    d.attachments.push({ name: `ref-${d.attachments.length + 1}.png`, size: "128 KB" });
    state.plusMenuOpen = false;
    showToast("已挂载模拟附件");
    render();
    return;
  }
  if (action === "remove-attachment") {
    currentDraft().attachments.splice(Number(btn.dataset.idx), 1);
    render();
    return;
  }
  if (action === "send-message") {
    sendMessage();
    return;
  }

  // Flow card actions
  if (action === "advance-discussion") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.completedTurns = c.data.maxTurns;
      c.data.state = "completed";
      c.data.summary = "双方已完成 2/2 轮有界只读讨论并达成一致。";
      showToast("有界讨论已收敛");
      render();
    }
    return;
  }
  if (action === "cancel-discussion") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.state = "cancelled";
      c.data.summary = "用户已取消讨论。";
      render();
    }
    return;
  }
  if (action === "submit-plan-review") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.state = "awaiting_user";
      c.data.reviewNote = "独立审核通过（只读）：范围清晰可验，请确认是否批准。";
      showToast("独立审核通过，等待你确认");
      render();
    }
    return;
  }
  if (action === "approve-plan") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.state = "approved";
      showToast(`已确认批准方案 v${c.data.version}`);
      render();
    }
    return;
  }
  if (action === "reject-plan") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.state = "rejected";
      c.data.rejectReason = state.rejectReasonByPlan[c.id] || "需进一步收敛范围";
      render();
    }
    return;
  }
  if (action === "freeze-dispatch-plan") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.dispatched = true;
      project.timeline.push({
        id: `card-dr-new-${Date.now()}`,
        type: "card",
        cardKind: "round_lifecycle",
        time: nowTime(),
        data: {
          id: `dr-new-${Date.now()}`,
          taskId: "T2",
          roundLabel: "round-003",
          parentRoundLabel: null,
          planVersion: c.data.version,
          state: "running",
          writePermission: true,
          queuePos: `#${project.queue.length + 1}`,
          submissionSummary: null,
          files: c.data.paths.map((p) => ({ path: p.path, op: p.op, note: "授权范围" })),
          checks: [],
          conflicts: [],
          appliedPaths: [],
          closureStatus: "pending",
          cleanupStatus: "none",
          summaryMarkdown: "# T2 / round-003 唯一摘要 (v1)\n\n- 正式裁决：独立验收通过\n- 写权限：已关闭",
        },
      });
      showToast("已冻结范围并派工至候选区");
      render();
      const s = document.getElementById("stream-scroll");
      if (s) s.scrollTop = s.scrollHeight;
    }
    return;
  }
  if (action === "simulate-submit") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.state = "submitted";
      c.data.writePermission = false;
      c.data.submissionSummary = "实施方已提交变更并声明自测通过（自测声明 ≠ 独立验收通过）。";
      render();
    }
    return;
  }
  if (action === "cancel-round-run") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.state = "unknown";
      c.data.writePermission = false;
      c.data.failureReason = "用户已取消执行，结果未知，需显式开启修正轮。";
      render();
    }
    return;
  }
  if (action === "run-verify") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    const pass = btn.dataset.outcome === "pass";
    if (c) {
      c.data.state = pass ? "verified" : "failed";
      c.data.checks = pass
        ? [
            { id: "A1", label: "核心逻辑", status: "passed", detail: "exit 0" },
            { id: "A2", label: "边界用例", status: "passed", detail: "独立复测通过" },
          ]
        : [
            { id: "A1", label: "核心逻辑", status: "passed", detail: "exit 0" },
            { id: "A2", label: "边界用例", status: "failed", detail: "边界返回空数组" },
          ];
      c.data.failureReason = pass ? null : "A2 未通过；已保留 A1 通过项，可开启修正轮。";
      render();
    }
    return;
  }
  if (action === "start-retry-round") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.hasChildRetry = true;
      project.timeline.push({
        id: `card-retry-${Date.now()}`,
        type: "card",
        cardKind: "round_lifecycle",
        time: nowTime(),
        data: {
          id: `dr-retry-${Date.now()}`,
          taskId: c.data.taskId,
          roundLabel: "round-004",
          parentRoundLabel: c.data.roundLabel,
          planVersion: c.data.planVersion,
          state: "verified",
          writePermission: false,
          queuePos: `#${project.queue.length + 1}`,
          preservedItems: ["A1 核心逻辑"],
          carriedIssue: "A2 边界返回空数组",
          files: c.data.files,
          checks: [
            { id: "A1", label: "核心逻辑", status: "passed", detail: "沿用已通过项" },
            { id: "A2", label: "边界用例", status: "passed", detail: "复测通过" },
          ],
          conflicts: [],
          appliedPaths: [],
          closureStatus: "pending",
          cleanupStatus: "none",
          summaryMarkdown: "# 修正轮 round-004 唯一摘要 (v1)\n\n- 保留 A1，修复并验证 A2",
        },
      });
      showToast("已开启修正轮并复测通过");
      render();
    }
    return;
  }
  if (action === "resolve-conflict") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c?.data.conflicts?.[Number(btn.dataset.conflictIdx)]) {
      c.data.conflicts[Number(btn.dataset.conflictIdx)].resolved = true;
      showToast("冲突已模拟解决，请显式确认回写");
      render();
    }
    return;
  }
  if (action === "confirm-apply") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.state = "applied";
      c.data.appliedPaths = (c.data.files || []).map((f) => f.path);
      showToast("已显式确认回写主工作区");
      render();
    }
    return;
  }
  if (action === "close-round") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.closureStatus = "complete";
      c.data.writePermission = false;
      const t2 = project.tasks.find((t) => t.id === "T2");
      if (t2) {
        t2.state = "verified";
        const r2 = t2.rounds.find((r) => r.id === "T2-R2");
        if (r2) {
          r2.businessState = "applied";
          r2.closureStatus = "complete";
          r2.summaryRef = { status: "available", version: 1, verifiedBody: true, markdown: c.data.summaryMarkdown };
        }
      }
      showToast("收尾关轮完成，唯一摘要 v1 已生成");
      render();
    }
    return;
  }
  if (action === "simulate-closure-blocked") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.closureStatus = "blocked";
      showToast("已模拟收尾受阻，可点击恢复");
      render();
    }
    return;
  }
  if (action === "recover-closure") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.closureStatus = "complete";
      showToast("已恢复并完成关轮");
      render();
    }
    return;
  }
  if (action === "start-next-task") {
    const t3 = project.tasks.find((t) => t.id === "T3");
    if (t3) {
      t3.state = "in_progress";
      t3.blockedReason = null;
      project.activeTaskId = "T3";
    }
    project.timeline.push({ id: `evt-${Date.now()}`, type: "system", text: "已解除阻塞，进入 T3「导出 CSV 与对账校验」", time: nowTime() });
    showToast("已进入下一任务 T3");
    render();
    return;
  }
  if (action === "ack-unknown-card") {
    const c = project.timeline.find((t) => t.id === btn.dataset.cardId);
    if (c) {
      c.data.acknowledged = true;
      const job = project.queue.find((j) => j.id === c.data.jobId);
      if (job) job.unknownAcknowledged = true;
      showToast("已显式确认未知结果（未自动重放）");
      render();
    }
    return;
  }

  // Settings actions
  if (action === "edit-role") { state.editingRoleId = btn.dataset.roleId; render(); return; }
  if (action === "cancel-role-edit") { state.editingRoleId = null; render(); return; }
  if (action === "save-role-edit") {
    const r = roleById(project, btn.dataset.roleId);
    if (r) {
      r.backend = document.getElementById("edit-role-backend")?.value || r.backend;
      r.model = r.backend === "none" ? null : document.getElementById("edit-role-model")?.value || null;
      r.effort = r.backend === "none" ? null : document.getElementById("edit-role-effort")?.value || null;
      r.configValid = r.backend !== "none";
      r.providerStatus = r.backend === "none" ? "unconfigured" : "ready";
      r.runtimeEvidence = "unverified";
      state.editingRoleId = null;
      showToast(`已保存 ${r.name} 配置`);
      render();
    }
    return;
  }
  if (action === "close-role-session") {
    const r = roleById(project, btn.dataset.roleId);
    if (r?.session) { r.session.status = "closed"; showToast("已结束独立会话"); render(); }
    return;
  }
  if (action === "save-collab-config") {
    project.collaborationConfig.implementationRoleId = document.getElementById("cfg-impl-role")?.value || null;
    project.collaborationConfig.reviewRoleId = document.getElementById("cfg-rev-role")?.value || null;
    project.collaborationConfig.discussionRoleId = document.getElementById("cfg-disc-role")?.value || null;
    showToast("协作角色组合已保存");
    render();
    return;
  }
  if (action === "check-codex") { showToast("Codex 复检通过（模拟）"); return; }
  if (action === "select-task") {
    state.selectedTaskId = btn.dataset.taskId;
    const t = project.tasks.find((x) => x.id === state.selectedTaskId);
    state.selectedRoundId = t?.rounds[t.rounds.length - 1]?.id || "";
    render();
    return;
  }
  if (action === "select-round") { state.selectedRoundId = btn.dataset.roundId; render(); return; }
  if (action === "load-round-summary") { state.loadedSummaries[btn.dataset.roundId] = true; showToast("摘要正文已按需校验"); render(); return; }
  if (action === "create-task") {
    const title = document.getElementById("new-task-title")?.value.trim();
    const dep = document.getElementById("new-task-dep")?.value;
    if (!title) { showToast("请输入任务名称"); return; }
    const id = `T${project.tasks.length + 1}`;
    project.tasks.push({ id, title, state: dep ? "blocked" : "draft", dependsOn: dep ? [dep] : [], blockedReason: dep ? `等待 ${dep}` : null, rounds: [] });
    state.selectedTaskId = id;
    render();
    return;
  }
  if (action === "create-round") {
    const t = project.tasks.find((x) => x.id === btn.dataset.taskId);
    if (t) {
      const rId = `${t.id}-R${t.rounds.length + 1}`;
      t.rounds.push({ id: rId, label: `round-00${t.rounds.length + 1}`, title: "新轮次草案", verdict: "draft", businessState: "frozen", closureStatus: "pending", cleanupStatus: "none", runs: [], summaryRef: { status: "missing", version: null, reason: "尚未关轮" } });
      state.selectedRoundId = rId;
      render();
    }
    return;
  }
  if (action === "start-next-queue") {
    const next = project.queue.find((j) => j.state === "queued");
    if (next) { next.state = "running"; next.runId = `run-sim-${next.sequence}`; next.note = "已显式启动（模拟）"; render(); }
    return;
  }
  if (action === "cancel-queue-job") {
    const j = project.queue.find((x) => x.id === btn.dataset.jobId);
    if (j) { j.state = "cancelled"; j.note = "已取消"; render(); }
    return;
  }
  if (action === "ack-queue-job") {
    const j = project.queue.find((x) => x.id === btn.dataset.jobId);
    if (j) { j.unknownAcknowledged = true; showToast("已确认未知结果"); render(); }
    return;
  }
  if (action === "view-run-log") { state.selectedRunLogId = btn.dataset.runId; render(); return; }
  if (action === "mock-create-backup") { project.backup.statusNote = `已创建模拟备份（${nowTime()}）`; showToast("备份完成（模拟）"); render(); return; }
  if (action === "mock-verify-backup") { project.backup.verified = true; project.backup.statusNote = "备份完整性校验通过（模拟）"; showToast("校验通过"); render(); return; }
  if (action === "mock-create-restore") { project.backup.restoreNote = `已恢复至只读副本：${document.getElementById("bk-restore-target")?.value || project.backup.restoreTarget}`; render(); return; }
  if (action === "open-restored-copy") { state.settingsOpen = false; applyScenario("readonly"); return; }
  if (action === "return-original") { applyScenario("normal"); return; }
  if (action === "release-consumer") {
    const entry = project.space.entries.find((x) => x.id === btn.dataset.entryId);
    const cons = entry?.consumers.find((c) => c.id === btn.dataset.consumerId);
    if (cons) { cons.state = "released"; entry.note = "引用已释放，可预览清理"; render(); }
    return;
  }
  if (action === "preview-cleanup") {
    const targets = project.space.entries.filter((e) => e.selected && e.presence !== "cleaned");
    project.space.cleanupPlan = { targets, reclaimableBytes: targets.reduce((s, e) => s + (e.bytes || 0), 0) };
    project.space.cleanupResult = null;
    render();
    return;
  }
  if (action === "cancel-cleanup") {
    project.space.cleanupPlan = null;
    project.space.cleanupResult = "已取消清理操作，未删除任何文件。";
    showToast("已取消清理");
    render();
    return;
  }
  if (action === "execute-cleanup") {
    const plan = project.space.cleanupPlan;
    if (plan) {
      for (const t of plan.targets) { t.presence = "cleaned"; t.selected = false; }
      project.space.totals.registeredBytes = Math.max(0, project.space.totals.registeredBytes - plan.reclaimableBytes);
      project.space.cleanupPlan = null;
      project.space.cleanupResult = `模拟清理完成：已清理 ${plan.targets.length} 项（物理释放量：未测量）。`;
      render();
    }
    return;
  }
  if (action === "open-project-modal") {
    state.lastOpenerId = "btn-nav-toggle";
    state.navOpen = false;
    state.modal = "open_project";
    render();
    document.getElementById("modal-proj-path")?.focus();
    return;
  }
  if (action === "close-modal" && (e.target === btn || btn.tagName === "BUTTON")) {
    state.modal = null;
    render();
    document.getElementById(state.lastOpenerId || "btn-nav-toggle")?.focus();
    return;
  }
  if (action === "confirm-open-project") {
    state.modal = null;
    showToast("已幂等打开项目，保留原有历史上下文");
    render();
    return;
  }
});

document.addEventListener("change", (e) => {
  const el = e.target;
  const action = el.dataset?.action;
  if (!action) return;
  const project = currentProject();
  if (action === "change-viewer") { state.viewer = el.value; state.navOpen = false; render(); return; }
  if (action === "toggle-space-entry") {
    const entry = project.space.entries.find((x) => x.id === el.dataset.entryId);
    if (entry) { entry.selected = el.checked; project.space.cleanupPlan = null; render(); }
    return;
  }
  if (action === "preview-role-backend") {
    const role = roleById(project, el.dataset.roleId);
    if (role) {
      const cap = backendMeta(el.value);
      role.backend = el.value;
      role.model = cap?.models?.[0]?.id || null;
      role.effort = cap?.models?.[0]?.defaultEffort || null;
      render();
    }
  }
});

document.addEventListener("input", (e) => {
  if (e.target.dataset?.action === "plan-reject-input") {
    state.rejectReasonByPlan[e.target.dataset.cardId] = e.target.value;
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (state.modal) {
      state.modal = null;
      render();
      document.getElementById(state.lastOpenerId || "btn-nav-toggle")?.focus();
    } else if (state.settingsOpen) {
      state.settingsOpen = false;
      state.editingRoleId = null;
      render();
      document.getElementById(state.lastOpenerId || "btn-open-settings")?.focus();
    } else if (state.navOpen) {
      state.navOpen = false;
      render();
      document.getElementById("btn-nav-toggle")?.focus();
    } else if (state.mentionOpen || state.plusMenuOpen) {
      state.mentionOpen = false;
      state.plusMenuOpen = false;
      render();
      document.getElementById("composer-input")?.focus();
    }
  }
});

render();
