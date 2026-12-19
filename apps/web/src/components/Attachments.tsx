import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Attachment } from "../types.ts";
import { ChevronDownIcon, CloseIcon, PaperclipIcon } from "./Icons.tsx";
import { loadPreview, type AttachedFile, type Preview, type ReadAttachment } from "./attachmentPreview.ts";
import "./Attachments.css";

export type { ReadAttachment };

function fileSize(bytes: number) {
  return bytes < 1024 ? bytes + " B" : bytes < 1024 * 1024
    ? Math.ceil(bytes / 1024) + " KB" : (bytes / 1024 / 1024).toFixed(1) + " MB";
}

function fileKey(file: AttachedFile, index: number) {
  return JSON.stringify([index, file.name, "sha256" in file ? file.sha256 : [file.size, file.lastModified]]);
}

function failure(error: unknown) {
  return error instanceof Error && error.constructor === Error ? error.message : "读取失败，请重试";
}

function Download({ file, read, label = false }: { file: Attachment; read: ReadAttachment; label?: boolean }) {
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => () => request.current?.abort(), []);
  async function save() {
    if (request.current) return;
    setError("");
    setBusy(true);
    const controller = new AbortController();
    request.current = controller;
    try {
      const blob = await read(file, controller.signal);
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob.slice(0, blob.size, "application/octet-stream"));
      try {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = file.name;
        anchor.click();
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch (e) {
      if (!controller.signal.aborted) setError(failure(e));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <>
    <button type="button" className="attachment-save" aria-label={"下载 " + file.name} title="下载"
      disabled={busy} onClick={() => void save()}>
      <svg aria-hidden="true" viewBox="0 0 24 24" width="15" height="15" fill="none"
        stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5" />
      </svg>
      {label && (busy ? "下载中" : "下载")}
    </button>
    {error && <span role="alert" className="attachment-error">{error}</span>}
  </>;
}

function Picture({ image, name }: { image: Blob; name: string }) {
  const [url, setUrl] = useState("");
  const [width, setWidth] = useState(0);
  const [fits, setFits] = useState(false);
  const [zoom, setZoom] = useState(0);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    const source = URL.createObjectURL(image);
    setUrl(source);
    return () => URL.revokeObjectURL(source);
  }, [image]);
  if (invalid) return <p role="status">图片损坏，无法预览</p>;
  return <>
    <div className="preview-image" tabIndex={0} aria-label="图片内容">
      {url && <img alt={name} src={url} className={zoom ? "magnified" : ""}
        style={zoom ? { width: width * zoom } : undefined}
        onLoad={({ currentTarget }) => {
          setWidth(currentTarget.naturalWidth);
          setFits(currentTarget.clientWidth >= currentTarget.naturalWidth);
        }} onError={() => setInvalid(true)} />}
    </div>
    <div className="preview-zoom">
      <button type="button" aria-label="缩小" disabled={!zoom} onClick={() => setZoom(zoom > 1 ? zoom / 2 : 0)}>−</button>
      <button type="button" title={zoom ? "适应窗口" : "查看原图"} onClick={() => setZoom(zoom ? 0 : 1)}>
        {zoom ? zoom * 100 + "%" : "适应窗口"}
      </button>
      <button type="button" aria-label="放大" disabled={!width || zoom >= 4}
        onClick={() => setZoom(zoom ? zoom * 2 : fits ? 2 : 1)}>＋</button>
    </div>
  </>;
}

function Content({ file, read }: { file: AttachedFile; read?: ReadAttachment }) {
  const [preview, setPreview] = useState<Preview | string>();
  // Mounted per immutable attachment in a workspace, viewer and conversation.
  // Ordinary timeline refreshes replace the metadata objects, not the bytes.
  useLayoutEffect(() => {
    const controller = new AbortController();
    void loadPreview(file, controller.signal, read).then(result => {
      if (!controller.signal.aborted) setPreview(result);
    }, error => {
      if (!controller.signal.aborted) setPreview(failure(error));
    });
    return () => controller.abort();
  }, []);
  if (!preview || typeof preview === "string") return <p role="status">{preview || "正在读取附件…"}</p>;
  if ("image" in preview) return <Picture image={preview.image} name={file.name} />;
  if (!preview.text) return <p role="status">文件为空</p>;
  return <pre tabIndex={0}>{preview.text}</pre>;
}

function PreviewDialog({ files, read, initial, close }: {
  files: AttachedFile[]; read?: ReadAttachment; initial: number; close: () => void;
}) {
  const [index, setIndex] = useState(initial);
  const ref = useRef<HTMLDialogElement>(null);
  const file = files[index];
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const step = (by: number) => setIndex(current => (current + by + files.length) % files.length);
  return createPortal(
    <dialog className="preview-dialog" aria-label="附件预览" ref={ref}
      onCancel={event => { event.preventDefault(); close(); }}
      onClick={event => { if (event.target === ref.current) close(); }}
      onKeyDown={event => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
            files.length <= 1 || !window.getSelection()?.isCollapsed) return;
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        if (event.target instanceof HTMLElement && event.target.closest(".preview-image")?.querySelector(".magnified")) return;
        event.preventDefault();
        step(event.key === "ArrowRight" ? 1 : -1);
      }}>
      <section>
        <header>
          <strong title={file.name}>{file.name}</strong>
          {files.length > 1 && <div className="preview-step">
            <button type="button" aria-label="上一个附件" title="上一个附件 (←)" onClick={() => step(-1)}><ChevronDownIcon /></button>
            <span aria-live="polite">{index + 1} / {files.length}</span>
            <button type="button" aria-label="下一个附件" title="下一个附件 (→)" onClick={() => step(1)}><ChevronDownIcon /></button>
          </div>}
          {read && "sha256" in file && <Download key={fileKey(file, index)} file={file} read={read} label />}
          <button type="button" title="关闭 (Esc)" aria-label="关闭预览" onClick={close}><CloseIcon /></button>
        </header>
        <div className="preview-body">
          <Content key={fileKey(file, index)} file={file} read={read} />
        </div>
      </section>
    </dialog>, document.body,
  );
}

type Props = { files: Attachment[]; read: ReadAttachment } |
  { files: File[]; disabled: boolean; remove: (index: number) => void };

export function Attachments(props: Props) {
  const [opened, setOpened] = useState<number | null>(null);
  const { files } = props;
  const disabled = "disabled" in props && props.disabled;
  useEffect(() => {
    if (disabled) setOpened(null);
  }, [disabled]);
  return <>
    {files.map((file, index) =>
      <span key={fileKey(file, index)} className={"attach-pill attachment-item" + (file instanceof File ? " composer-chip" : "")}>
        <button type="button" className="attachment" disabled={disabled} title={"预览 " + file.name}
          aria-label={"预览 " + file.name} onClick={() => setOpened(index)}>
          <PaperclipIcon size={14} />
          <span className="attachment-name">{file instanceof File ? "附件：" : ""}{file.name}</span>
          {file instanceof File && <small>{fileSize(file.size)}</small>}
        </button>
        {"read" in props ?
          <Download file={props.files[index]} read={props.read} /> :
          <button type="button" disabled={disabled} aria-label={"移除附件 " + file.name}
            onClick={() => props.remove(index)}><CloseIcon size={14} /></button>}
      </span>)}
    {opened !== null && files[opened] && !disabled &&
      <PreviewDialog files={files} read={"read" in props ? props.read : undefined}
        initial={opened} close={() => setOpened(null)} />}
  </>;
}
