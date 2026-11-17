import { useMemo, useRef, useState } from "react";

export interface ComposerRole {
  id: string;
  name: string;
  kind: string;
  agentConfig: string;
}

export interface ComposerMessage {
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

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function ChatComposer({ roles, sending, readOnly = false, onSend }: {
  roles: ComposerRole[];
  sending: boolean;
  readOnly?: boolean;
  onSend: (message: ComposerMessage, requestId: string) => Promise<boolean>;
}) {
  const [body, setBody] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [menu, setMenu] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [active, setActive] = useState(0);
  const [files, setFiles] = useState<File[]>([]);
  const [composing, setComposing] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<"idle" | "saved" | "failed">("idle");
  const draftRequest = useRef<{ key: string; id: string } | null>(null);
  const submitting = useRef(false);
  const version = useRef(0);
  const bodyRef = useRef("");
  const selectedRef = useRef<string[]>([]);
  const filesRef = useRef<File[]>([]);
  const area = useRef<HTMLTextAreaElement | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const candidates = useMemo(() => {
    if (showAll) return roles;
    return roles.filter((role) => {
      const query = body.slice(body.lastIndexOf("@") + 1).toLowerCase();
      return !query || `${role.name} ${role.agentConfig} ${role.kind}`.toLowerCase().includes(query);
    });
  }, [roles, body, showAll]);

  const addMention = (role: ComposerRole) => {
    if (selected.includes(role.id)) { setMenu(false); return; }
    const label = labelFor(role, roles);
    version.current += 1;
    bodyRef.current = `${bodyRef.current}${bodyRef.current && !bodyRef.current.endsWith(" ") ? " " : ""}@${label} `;
    selectedRef.current = [...selectedRef.current, role.id];
    setBody(bodyRef.current);
    setSelected(selectedRef.current);
    setStatus("idle");
    setMenu(false);
    setShowAll(false);
    setActive(0);
    area.current?.focus();
  };

  const change = (value: string) => {
    version.current += 1;
    bodyRef.current = value;
    const nextSelected = selectedRef.current.filter((id) => {
      const role = roles.find((item) => item.id === id);
      return role ? present(value, labelFor(role, roles)) : false;
    });
    selectedRef.current = nextSelected;
    setBody(value);
    setSelected(nextSelected);
    setStatus("idle");
    if (value.endsWith("@")) setMenu(true);
    if (!value.includes("@")) setMenu(false);
  };

  const submit = async () => {
    if (readOnly || submitting.current || composing) return;
    if (!body.trim() && files.length === 0) return;
    if (roles.length === 0) { setError("请先在群设置中添加角色"); setStatus("failed"); return; }
    submitting.current = true;
    const snapshot = {
      body: bodyRef.current, selected: [...selectedRef.current], files: [...filesRef.current],
      fileKey: filesRef.current.map((file) => `${file.name}:${file.size}:${file.lastModified}`).join("|"),
      version: version.current,
    };
    try {
      const fallback = roles.find((role) => role.kind === "implementation") ?? roles[0];
      const roleId = snapshot.selected.find((id) => roles.some((role) => role.id === id)) ?? fallback.id;
      const attachments = await Promise.all(snapshot.files.map(async (file) => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        return { name: file.name, mime: file.type || "application/octet-stream", data: btoa(binary),
          sha: hex(await crypto.subtle.digest("SHA-256", bytes)) };
      }));
      const key = JSON.stringify({ body: snapshot.body, selected: snapshot.selected,
        attachments: attachments.map((item) => ({ name: item.name, mime: item.mime, sha: item.sha })) });
      if (!draftRequest.current || draftRequest.current.key !== key) {
        draftRequest.current = { key, id: crypto.randomUUID() };
      }
      const ok = await onSend({
        body: snapshot.body, roleId, mentions: snapshot.selected,
        attachments: attachments.map(({ name, mime, data }) => ({ name, mime, data })),
      }, draftRequest.current.id);
      if (ok) {
        setError(""); setStatus("saved"); draftRequest.current = null;
        if (version.current === snapshot.version) {
          bodyRef.current = ""; selectedRef.current = []; filesRef.current = [];
          setBody(""); setSelected([]); setFiles([]);
        }
      } else {
        setStatus("failed");
        setError("发送失败，草稿和附件已保留；重试沿用同一请求");
      }
    } catch {
      setStatus("failed");
      setError("附件读取失败，草稿和附件已保留");
    } finally {
      submitting.current = false;
    }
  };

  return (
    <section className="composer" aria-label="composer">
      {menu && (
        <ul className="mention-menu" role="listbox" aria-label="mention-candidates">
          {candidates.length === 0 && <li>没有可选角色</li>}
          {candidates.map((role, index) => (
            <li key={role.id} role="option" aria-selected={index === active}
              className={index === active ? "active" : ""}
              onMouseDown={(event) => { event.preventDefault(); addMention(role); }}>
              @{labelFor(role, roles)} · {role.kind} · {role.agentConfig}
            </li>
          ))}
        </ul>
      )}
      <textarea ref={area} aria-label="message-body" value={body} disabled={sending || readOnly}
        placeholder={readOnly ? "恢复副本（只读模式）：禁止发送消息或写入" : "输入消息，@ 提及成员"}
        onChange={(event) => change(event.target.value)}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={() => setComposing(false)}
        onKeyDown={(event) => {
          if (readOnly) return;
          if (event.key === "ArrowDown" && menu) { event.preventDefault(); setActive((value) => value + 1); }
          else if (event.key === "ArrowUp" && menu) { event.preventDefault(); setActive((value) => Math.max(0, value - 1)); }
          else if (event.key === "Enter" && menu) {
            event.preventDefault();
            const role = candidates[active] ?? candidates[0];
            if (role) addMention(role);
          } else if (event.key === "Escape" && menu) { event.preventDefault(); setMenu(false); }
          else if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void submit(); }
        }} />
      <div className="composer-actions">
        <button type="button" disabled={sending || readOnly} onClick={() => { setShowAll(true); setMenu(true); area.current?.focus(); }}>@ 提及</button>
        <input ref={fileInput} aria-label="attachment" type="file" multiple hidden
          disabled={sending || readOnly}
          onChange={(event) => {
            version.current += 1;
            filesRef.current = Array.from(event.target.files ?? []);
            setFiles(filesRef.current);
            setStatus("idle");
          }} />
        <button type="button" className="file-button" disabled={sending || readOnly}
          onClick={() => fileInput.current?.click()}>添加附件</button>
        <button type="button" disabled={sending || readOnly} onClick={() => void submit()}>
          {sending ? "发送中…" : "发送"}
        </button>
      </div>
      {readOnly && <p className="hint">恢复副本为只读模式，不允许写入或启动本地诊断。</p>}
      {files.length > 0 && <div className="attachments">附件：{files.map((file) => file.name).join("、")}</div>}
      {error && <p role="alert" className="error">{error}</p>}
      {status === "saved" && <p className="hint" role="status">已保存；Agent 未连接，未投递。</p>}
      {status === "failed" && <p className="hint">未保存；请重试。</p>}
    </section>
  );
}
