import { useEffect, useMemo, useRef, useState } from "react";
import { AtIcon, BuildIcon, PlanIcon, PlusIcon, SendIcon } from "./Icons.tsx";
import {
  formatShortcut,
  readPlatformDraft,
  registerDraftFlushHandler,
  writePlatformDraft,
  type DesktopAttachmentDesc,
  type DraftWriteResult,
} from "../platform.ts";

export interface ComposerRole {
  id: string;
  name: string;
  kind: string;
  agentConfig: string;
  backend?: string;
  model?: string | null;
  effort?: string | null;
  providerStatus?: string;
}

export interface ComposerMessage {
  workTaskId?: string;
  body: string;
  roleId: string | null;
  mentions: string[];
  attachments: Array<{ name: string; mime: string; data: string }>;
}

function labelFor(role: ComposerRole, roles: ComposerRole[]): string {
  const same = roles.filter((item) => item.name === role.name);
  if (same.length === 1) return role.name;
  for (let length = 4; length <= role.id.length; length += 1) {
    const label = `${role.name}#${role.id.slice(0, length)}`;
    if (same.filter((item) => `${item.name}#${item.id.slice(0, length)}` === label).length === 1) {
      return label;
    }
  }
  return `${role.name}#${role.id}`;
}

function present(body: string, label: string): boolean {
  return new RegExp(`(^|\\s)@${label.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}(?=\\s|$)`).test(body);
}

export function ChatComposer({
  workspaceRoot = "",
  projectId = "",
  conversationId = null,
  tasks = [],
  switching = false,
  overlayOpen = false,
  viewer = "owner",
  roles,
  sending: _sending = false,
  readOnly = false,
  unbound = false,
  onUnboundSend,
  workMode = "plan",
  onWorkModeChange,
  starterPrompt = null,
  mentionInsert = null,
  onSend,
}: {
  workspaceRoot?: string;
  projectId?: string;
  conversationId?: string | null;
  tasks?: { id: string; label: string }[];
  switching?: boolean;
  overlayOpen?: boolean;
  viewer?: string;
  roles: ComposerRole[];
  sending?: boolean;
  readOnly?: boolean;
  unbound?: boolean;
  onUnboundSend?: () => void;
  workMode?: "plan" | "build";
  onWorkModeChange?: (mode: "plan" | "build") => void;
  starterPrompt?: { text: string; seq: number } | null;
  mentionInsert?: { roleId: string; roleName: string; seq: number } | null;
  onSend: (message: ComposerMessage, requestId: string) => Promise<boolean | { saved: boolean; notice: string }>;
}) {
  const [taskChoices, setTaskChoices] = useState<Record<string, string>>({});
  const choiceKey = JSON.stringify([projectId, conversationId, viewer]);
  const choice = taskChoices[choiceKey];
  const workTaskId = choice === undefined && tasks.length === 1
    ? tasks[0].id : tasks.find(t => t.id === choice)?.id;
  const sendScope = JSON.stringify([choiceKey, workTaskId]);
  const sendScopeRef = useRef(sendScope);
  sendScopeRef.current = sendScope;
  const [body, setBody] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [menu, setMenu] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [active, setActive] = useState(0);
  const [files, setFiles] = useState<File[]>([]);
  const [attachmentNotice, setAttachmentNotice] = useState(false);
  const [savedAttachmentNames, setSavedAttachmentNames] = useState<string[]>([]);
  const [composing, setComposing] = useState(false);
  const [error, setError] = useState("");
  const [draftWarning, setDraftWarning] = useState("");
  const [deliveryNotice, setDeliveryNotice] = useState("");

  const submitting = useRef(false);
  const version = useRef(0);
  const draftRevisionRef = useRef<number>(0);
  const loadSeqRef = useRef(0);
  const writeSeqRef = useRef(0);
  const loadPromiseRef = useRef<Promise<void> | null>(null);
  const inFlightWriteRef = useRef<Promise<DraftWriteResult> | null>(null);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const scopeRef = useRef<{ workspaceRoot: string; projectId: string; viewer: string }>({
    workspaceRoot,
    projectId,
    viewer,
  });
  const bodyRef = useRef("");
  const selectedRef = useRef<string[]>([]);
  const filesRef = useRef<File[]>([]);
  const attachmentNoticeRef = useRef(false);
  const savedAttachmentDescsRef = useRef<DesktopAttachmentDesc[]>([]);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirtyRef = useRef(false);
  const area = useRef<HTMLTextAreaElement | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);

  const isSameScope = (targetRoot: string, targetProjectId: string, targetViewer: string) =>
    scopeRef.current.workspaceRoot === targetRoot &&
    scopeRef.current.projectId === targetProjectId &&
    scopeRef.current.viewer === targetViewer;

  const flushDraftNow = async (
    targetRoot = scopeRef.current.workspaceRoot,
    targetProjectId = scopeRef.current.projectId,
    targetViewer = scopeRef.current.viewer,
  ): Promise<DraftWriteResult> => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (!targetProjectId.trim() || readOnlyRef.current) {
      dirtyRef.current = false;
      return { ok: true };
    }
    // Wait for any initial load on the same scope so expectedRevision is accurate
    if (loadPromiseRef.current && isSameScope(targetRoot, targetProjectId, targetViewer)) {
      await loadPromiseRef.current;
    }
    if (inFlightWriteRef.current && isSameScope(targetRoot, targetProjectId, targetViewer)) {
      await inFlightWriteRef.current;
    }
    if (!isSameScope(targetRoot, targetProjectId, targetViewer)) {
      return { ok: true };
    }

    const writeSeq = ++writeSeqRef.current;
    dirtyRef.current = false;
    const attachmentDescriptions: DesktopAttachmentDesc[] =
      filesRef.current.length > 0
        ? filesRef.current.map((f) => ({ name: f.name, size: f.size, mime: f.type || "application/octet-stream" }))
        : savedAttachmentDescsRef.current;

    const writePromise = writePlatformDraft({
      workspaceRoot: targetRoot,
      projectId: targetProjectId,
      viewer: targetViewer,
      expectedRevision: draftRevisionRef.current,
      body: bodyRef.current,
      selectedRoleIds: selectedRef.current,
      hadAttachments: filesRef.current.length > 0 || attachmentNoticeRef.current,
      attachmentDescriptions,
    });
    inFlightWriteRef.current = writePromise;
    let result: DraftWriteResult;
    try {
      result = await writePromise;
    } finally {
      if (inFlightWriteRef.current === writePromise) {
        inFlightWriteRef.current = null;
      }
    }

    // Guard against stale async completion after switching projects or newer writes
    if (!isSameScope(targetRoot, targetProjectId, targetViewer) || writeSeqRef.current !== writeSeq) {
      return result;
    }
    if (result.ok && result.data) {
      draftRevisionRef.current = result.data.revision;
      setDraftWarning("");
    } else if (!result.ok) {
      dirtyRef.current = true;
      if (result.code === "DESKTOP_STATE_CONFLICT" && result.data) {
        draftRevisionRef.current = result.data.revision;
      }
      setDraftWarning(result.message || "草稿保存失败，已保留当前输入。");
    }
    return result;
  };

  const scheduleDraftSave = () => {
    if (readOnlyRef.current) return;
    dirtyRef.current = true;
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }
    const snapRoot = scopeRef.current.workspaceRoot;
    const snapPid = scopeRef.current.projectId;
    const snapViewer = scopeRef.current.viewer;
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null;
      void flushDraftNow(snapRoot, snapPid, snapViewer);
    }, 150);
  };

  // Load draft whenever workspaceRoot, projectId, or viewer changes (strictly guarded against stale async reads/writes)
  useEffect(() => {
    const prev = scopeRef.current;
    if (
      dirtyRef.current &&
      prev.projectId &&
      !readOnlyRef.current &&
      (prev.workspaceRoot !== workspaceRoot || prev.projectId !== projectId || prev.viewer !== viewer)
    ) {
      void flushDraftNow(prev.workspaceRoot, prev.projectId, prev.viewer);
    }
    scopeRef.current = { workspaceRoot, projectId, viewer };
    const seq = ++loadSeqRef.current;
    writeSeqRef.current += 1;
    version.current += 1;
    draftRevisionRef.current = 0;
    dirtyRef.current = false;

    if (!projectId.trim()) {
      loadPromiseRef.current = null;
      bodyRef.current = "";
      selectedRef.current = [];
      filesRef.current = [];
      attachmentNoticeRef.current = false;
      savedAttachmentDescsRef.current = [];
      setBody("");
      setSelected([]);
      setFiles([]);
      setAttachmentNotice(false);
      setSavedAttachmentNames([]);
      setDraftWarning("");
      return;
    }

    let activeRead = true;
    const readPromise = readPlatformDraft(workspaceRoot, projectId, viewer).then((res) => {
      if (!activeRead || loadSeqRef.current !== seq) return;
      if (!isSameScope(workspaceRoot, projectId, viewer)) return;
      if (!res.ok) {
        setDraftWarning(res.message || "桌面草稿状态不可用，已保留原文件未覆盖。");
        return;
      }
      const data = res.data;
      const nextBody = data?.body ?? "";
      const rawSelected = data?.selectedRoleIds ?? [];
      const validSelected =
        roles.length > 0
          ? rawSelected.filter((id) => {
              const role = roles.find((item) => item.id === id);
              return role ? present(nextBody, labelFor(role, roles)) : false;
            })
          : rawSelected;
      const descs = data?.attachmentDescriptions ?? [];
      draftRevisionRef.current = data?.revision ?? 0;
      bodyRef.current = nextBody;
      selectedRef.current = validSelected;
      filesRef.current = [];
      attachmentNoticeRef.current = Boolean(data?.hadAttachments);
      savedAttachmentDescsRef.current = descs;

      setBody(nextBody);
      setSelected(validSelected);
      setFiles([]);
      setAttachmentNotice(Boolean(data?.hadAttachments));
      setSavedAttachmentNames(descs.map((d) => d.name));
      setMenu(false);
      setShowAll(false);
      setActive(0);
      setError("");
      setDraftWarning(res.legacyRecoveryNotice || "");
      setDeliveryNotice("");
      if (fileInput.current) fileInput.current.value = "";
    });
    loadPromiseRef.current = readPromise;

    return () => {
      activeRead = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceRoot, projectId, viewer]);

  useEffect(() => {
    const unregisterFlush = registerDraftFlushHandler(async () => {
      if (readOnlyRef.current) {
        return { ok: true, dirty: false, saved: false };
      }
      if (!dirtyRef.current && !inFlightWriteRef.current && !debounceTimerRef.current) {
        return { ok: true, dirty: false, saved: false };
      }
      const res = await flushDraftNow();
      return {
        ok: res.ok,
        dirty: true,
        saved: res.ok,
        error: res.ok ? undefined : res.message || "草稿保存失败，已保留当前输入。",
      };
    });
    const onBeforeUnload = () => {
      if (dirtyRef.current && !readOnlyRef.current) {
        void flushDraftNow();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      unregisterFlush();
      window.removeEventListener("beforeunload", onBeforeUnload);
      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    setMenu(false);
    setShowAll(false);
    setActive(0);
  }, [conversationId, projectId]);

  useEffect(() => {
    if (overlayOpen) {
      setMenu(false);
      setShowAll(false);
    }
  }, [overlayOpen]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (event: PointerEvent) => {
      if (pillRef.current && !pillRef.current.contains(event.target as Node)) {
        setMenu(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenu(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menu]);

  const candidates = useMemo(() => {
    if (showAll) return roles;
    return roles.filter((role) => {
      const query = body.slice(body.lastIndexOf("@") + 1).toLowerCase();
      return !query || `${role.name} ${role.agentConfig} ${role.kind}`.toLowerCase().includes(query);
    });
  }, [roles, body, showAll]);

  const addMention = (role: ComposerRole) => {
    if (selectedRef.current.includes(role.id)) {
      setMenu(false);
      return;
    }
    if (selectedRef.current.length >= 2) {
      setMenu(false);
      setError("每条消息最多 @ 提及 2 个不同角色");
      return;
    }
    const label = labelFor(role, roles);
    version.current += 1;
    bodyRef.current = `${bodyRef.current}${bodyRef.current && !bodyRef.current.endsWith(" ") ? " " : ""}@${label} `;
    selectedRef.current = [...selectedRef.current, role.id];
    setError("");
    setDeliveryNotice("");
    setBody(bodyRef.current);
    setSelected(selectedRef.current);
    setMenu(false);
    setShowAll(false);
    setActive(0);
    scheduleDraftSave();
    area.current?.focus();
  };

  const removeMention = (roleId: string) => {
    selectedRef.current = selectedRef.current.filter((id) => id !== roleId);
    setSelected(selectedRef.current);
    scheduleDraftSave();
  };

  const removeFile = (targetIndex: number) => {
    version.current += 1;
    const nextFiles = filesRef.current.filter((_, idx) => idx !== targetIndex);
    filesRef.current = nextFiles;
    savedAttachmentDescsRef.current = nextFiles.map((f) => ({
      name: f.name,
      size: f.size,
      mime: f.type || "application/octet-stream",
    }));
    if (nextFiles.length === 0) {
      attachmentNoticeRef.current = false;
      setAttachmentNotice(false);
      if (fileInput.current) fileInput.current.value = "";
    }
    setFiles(nextFiles);
    setSavedAttachmentNames(nextFiles.map((f) => f.name));
    scheduleDraftSave();
  };

  const change = (value: string) => {
    version.current += 1;
    bodyRef.current = value;
    const nextSelected = selectedRef.current.filter((id) => {
      const role = roles.find((item) => item.id === id);
      return role ? present(value, labelFor(role, roles)) : false;
    });
    selectedRef.current = nextSelected;
    if (!value && filesRef.current.length === 0) {
      attachmentNoticeRef.current = false;
      savedAttachmentDescsRef.current = [];
      setAttachmentNotice(false);
      setSavedAttachmentNames([]);
    }
    setBody(value);
    setSelected(nextSelected);
    if (deliveryNotice) setDeliveryNotice("");
    scheduleDraftSave();
    if (value.endsWith("@")) {
      setShowAll(false);
      setMenu(true);
    }
    if (!value.includes("@")) setMenu(false);
  };

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    const nextHeight = Math.min(el.scrollHeight, 200);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > 200 ? "auto" : "hidden";
  }, [body]);

  const lastStarterSeqRef = useRef(0);
  useEffect(() => {
    if (!starterPrompt || starterPrompt.seq === lastStarterSeqRef.current) return;
    lastStarterSeqRef.current = starterPrompt.seq;
    if (readOnlyRef.current) return;
    change(starterPrompt.text);
    area.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [starterPrompt?.seq, starterPrompt?.text]);

  const lastMentionSeqRef = useRef(0);
  useEffect(() => {
    if (!mentionInsert || mentionInsert.seq === lastMentionSeqRef.current) return;
    lastMentionSeqRef.current = mentionInsert.seq;
    if (readOnlyRef.current) return;
    const role = roles.find((item) => item.id === mentionInsert.roleId);
    if (role) {
      if (selectedRef.current.includes(role.id)) {
        area.current?.focus();
        return;
      }
      addMention(role);
      return;
    }
    version.current += 1;
    bodyRef.current = `${bodyRef.current}${bodyRef.current && !bodyRef.current.endsWith(" ") ? " " : ""}@${mentionInsert.roleName} `;
    setBody(bodyRef.current);
    scheduleDraftSave();
    area.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mentionInsert?.seq, mentionInsert?.roleId, mentionInsert?.roleName]);

  const submit = async () => {
    if (readOnly || switching || submitting.current || composing) return;
    if (!bodyRef.current.trim() && filesRef.current.length === 0) return;
    if (unbound) {
      setError("请先选择一个项目目录");
      onUnboundSend?.();
      return;
    }
    submitting.current = true;
    const submitScope = { ...scopeRef.current };
    const snapshot = {
      body: bodyRef.current,
      selected: [...selectedRef.current],
      files: [...filesRef.current],
    };
    let payload: ComposerMessage;
    try {
      const attachments = await Promise.all(
        snapshot.files.map(async (file) => {
          const bytes = new Uint8Array(await file.arrayBuffer());
          let binary = "";
          for (const byte of bytes) binary += String.fromCharCode(byte);
          return {
            name: file.name,
            mime: file.type || "application/octet-stream",
            data: btoa(binary),
          };
        }),
      );
      payload = {
        workTaskId,
        body: snapshot.body,
        roleId: null,
        mentions: snapshot.selected,
        attachments,
      };
    } catch {
      setError("附件读取失败，草稿和附件已保留");
      submitting.current = false;
      return;
    }

    if (sendScopeRef.current !== sendScope || !isSameScope(submitScope.workspaceRoot, submitScope.projectId, submitScope.viewer)) {
      submitting.current = false;
      setError("已切换对话或任务，请确认内容后重新发送");
      return;
    }
    const requestId = crypto.randomUUID();
    if (
      scopeRef.current.workspaceRoot === submitScope.workspaceRoot &&
      scopeRef.current.projectId === submitScope.projectId &&
      scopeRef.current.viewer === submitScope.viewer
    ) {
      version.current += 1;
      bodyRef.current = "";
      selectedRef.current = [];
      filesRef.current = [];
      attachmentNoticeRef.current = false;
      savedAttachmentDescsRef.current = [];
      setBody("");
      setSelected([]);
      setFiles([]);
      setAttachmentNotice(false);
      setSavedAttachmentNames([]);
      setError("");
      setDeliveryNotice("");
      setMenu(false);
      setShowAll(false);
      if (area.current) {
        area.current.style.height = "auto";
        area.current.style.overflowY = "hidden";
      }
      if (fileInput.current) fileInput.current.value = "";
      void flushDraftNow(submitScope.workspaceRoot, submitScope.projectId, submitScope.viewer);
    }
    submitting.current = false;

    try {
      const ok = await onSend(payload, requestId);
      if (typeof ok === "object" && ok.saved && ok.notice) {
        setDeliveryNotice(ok.notice);
      }
    } catch {
      // Send failures are surfaced directly on the optimistic message bubble
    }
  };

  const composerPlaceholder = readOnly
    ? "恢复副本（只读模式）：禁止发送或写入"
    : workMode === "build"
      ? "描述小改动，查看差异后再决定是否应用…"
      : "描述需求，或 @成员 讨论方案…";

  return (
    <section className="composer float-bottom-wrap" aria-label="composer">
      <div className="float-bottom-inner">
      <div className={`composer-pill${workMode === "build" ? " mode-build" : ""}`} ref={pillRef}>
        {menu && (
          <ul className="mention-menu float-popover" role="listbox" aria-label="mention-candidates">
            {candidates.length === 0 && <li className="popover-head">没有可选角色</li>}
            {candidates.map((role, index) => {
              const rawBackend =
                role.model ||
                (role.backend && role.backend !== "none" ? role.backend : "") ||
                (role.agentConfig && role.agentConfig !== "none" ? role.agentConfig : "");
              return (
                <li
                  key={role.id}
                  role="option"
                  aria-selected={index === active}
                  className={`popover-item ${index === active ? "active" : ""}`}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    addMention(role);
                  }}
                >
                  <div className="popover-item-top">
                    <span>@{labelFor(role, roles)}</span>
                    <span className="role-kind-pill">
                      {role.kind === "implementation" ? "实施" : role.kind === "review" ? "审核" : role.kind === "discussion" ? "讨论" : role.kind}
                    </span>
                  </div>
                  <div className="popover-item-sub">
                    {rawBackend ? `${rawBackend}${role.effort ? ` / ${role.effort}` : ""}` : "未配置模型"}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {tasks.length > 0 && !switching && (
          <label className="composer-task-choice">
            <span>当前任务</span>
            <select aria-label="当前任务" value={workTaskId ?? ""} disabled={readOnly}
              onChange={event => setTaskChoices({ ...taskChoices, [choiceKey]: event.target.value })}>
              <option value="">普通对话</option>
              {tasks.map(task => <option key={task.id} value={task.id}>{task.label}</option>)}
            </select>
          </label>
        )}
        {(selected.length > 0 || files.length > 0) && (
          <div className="composer-chips">
            {selected.map((id) => {
              const role = roles.find((r) => r.id === id);
              if (!role) return null;
              return (
                <span key={id} className="inline-chip">
                  @{labelFor(role, roles)}
                  {role.model ? ` · ${role.model}` : ""}
                  <button type="button" aria-label={`移除 ${role.name}`} onClick={() => removeMention(id)}>
                    ×
                  </button>
                </span>
              );
            })}
            {files.map((file, idx) => (
              <span key={`${file.name}-${idx}`} className="attach-pill">
                <span>附件：{file.name}</span>
                <button
                  type="button"
                  className="attach-pill-remove"
                  aria-label={`移除附件 ${file.name}`}
                  onClick={() => removeFile(idx)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="composer-input-row">
          <textarea
            ref={area}
            className="composer-input"
            rows={1}
            aria-label="输入消息"
            data-testid="message-body"
            value={body}
            disabled={readOnly}
            placeholder={composerPlaceholder}
            onChange={(event) => change(event.target.value)}
            onBlur={() => {
              if (dirtyRef.current) {
                void flushDraftNow();
              }
            }}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={() => setComposing(false)}
            onKeyDown={(event) => {
              if (readOnly) return;
              if (event.key === "ArrowDown" && menu) {
                event.preventDefault();
                setActive((value) => (candidates.length > 0 ? (value + 1) % candidates.length : 0));
              } else if (event.key === "ArrowUp" && menu) {
                event.preventDefault();
                setActive((value) => (candidates.length > 0 ? (value - 1 + candidates.length) % candidates.length : 0));
              } else if ((event.key === "Enter" || event.key === "Tab") && menu) {
                event.preventDefault();
                const role = candidates[active] ?? candidates[0];
                if (role) addMention(role);
              } else if (event.key === "Escape" && menu) {
                event.preventDefault();
                setMenu(false);
              } else if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                if (!composing && !event.nativeEvent.isComposing) {
                  void submit();
                }
              }
            }}
          />
        </div>

        <div className="composer-toolbar">
          <div className="composer-toolbar-left">
            <input
              ref={fileInput}
              aria-label="attachment"
              type="file"
              multiple
              hidden
              disabled={readOnly}
              onChange={(event) => {
                version.current += 1;
                filesRef.current = Array.from(event.target.files ?? []);
                attachmentNoticeRef.current = false;
                savedAttachmentDescsRef.current = filesRef.current.map((f) => ({
                  name: f.name,
                  size: f.size,
                  mime: f.type || "application/octet-stream",
                }));
                setFiles(filesRef.current);
                setAttachmentNotice(false);
                setSavedAttachmentNames(filesRef.current.map((f) => f.name));
                setDeliveryNotice("");
                scheduleDraftSave();
              }}
            />
            <button
              type="button"
              className="composer-tool-btn file-button"
              disabled={readOnly}
              title="添加附件"
              aria-label="添加附件"
              onClick={() => fileInput.current?.click()}
            >
              <PlusIcon size={15} />
              <span className="hide-xs">附件</span>
            </button>
            <button
              type="button"
              className="composer-tool-btn"
              disabled={readOnly}
              title="@ 提及成员"
              aria-label="@ 提及"
              onClick={() => {
                setShowAll(true);
                setMenu((prev) => !prev);
                area.current?.focus();
              }}
            >
              <AtIcon size={14} />
              <span className="hide-xs">成员</span>
            </button>
            <div className="mode-segmented" role="radiogroup" aria-label="工作模式切换">
              <button
                type="button"
                role="radio"
                aria-checked={workMode === "plan"}
                className={`mode-seg-btn stamp ${workMode === "plan" ? "active stamp-plan" : "stamp-disabled"}`}
                title={`Plan 模式：只读讨论与方案整理 (${formatShortcut(".")})`}
                onClick={() => onWorkModeChange?.("plan")}
              >
                <PlanIcon size={12} />
                <span>方案</span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={workMode === "build"}
                className={`mode-seg-btn mode-build stamp ${workMode === "build" ? "active stamp-build" : "stamp-disabled"}`}
                disabled={readOnly}
                title={readOnly ? "只读恢复副本仅支持 Plan 模式" : `快速修改：由一位成员在副本中实施，你确认后应用 (${formatShortcut(".")})`}
                onClick={() => {
                  if (!readOnly) onWorkModeChange?.("build");
                }}
              >
                <BuildIcon size={12} />
                <span>快速修改</span>
              </button>
            </div>
          </div>

          <div className="composer-toolbar-right">
            <span className="composer-enter-hint hide-xs">Enter 发送</span>
            <button
              type="button"
              className={`send-circle btn-ink${!body.trim() && files.length === 0 ? " is-empty" : ""}`}
              disabled={readOnly}
              aria-label="发送"
              title="发送"
              onClick={() => void submit()}
            >
              <SendIcon size={14} />
              <span>发送</span>
            </button>
          </div>
        </div>

        {(readOnly || attachmentNotice || draftWarning || error || deliveryNotice) && (
          <div className="composer-status-row">
            {readOnly && <p className="hint">恢复副本为只读模式，不允许写入或启动本地诊断。</p>}
            {attachmentNotice && files.length === 0 && (
              <p className="hint" role="status">
                草稿已恢复；原选附件未持久化{savedAttachmentNames.length > 0 ? `（${savedAttachmentNames.join("、")}）` : ""}，如需发送请重新选择附件。
              </p>
            )}
            {draftWarning && (
              <p role="alert" className="error">
                {draftWarning}
              </p>
            )}
            {error && (
              <p role="alert" className="error">
                {error}
              </p>
            )}
            {deliveryNotice && (
              <p className="hint" role="status">
                {deliveryNotice}
              </p>
            )}
          </div>
        )}
      </div>
      </div>
    </section>
  );
}
