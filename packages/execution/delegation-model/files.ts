import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export type Files = Record<string, string | null>;
const MAX_FILE_BYTES = 32 * 1024;
const MAX_SOURCE_BYTES = 96 * 1024;
const TEXT_FILE = /\.(html?|css|scss|less|js|jsx|ts|tsx|mjs|cjs|vue|svelte|md|txt|json|py|rs|go|java|c|cpp|h|svg|xml|sql)$/i;
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i;
const PRIVATE = /(?:^|[._-])(?:env|credentials?|secrets?|tokens?|passwords?|api[_-]?keys?|id_(rsa|ed25519|ecdsa|dsa)|private[_-]?key|auth|keystore|service[_-]?account)(?:[._-]|$)/i;
const CONTROL = /^(node_modules|workflows?|hooks?|startup|autostart|scripts?|config|settings|launch|tasks|package|package-lock|npm-shrinkwrap|composer|tsconfig|jsconfig|manifest|deno|turbo|vercel|firebase|build|deploy|install|postinstall|bootstrap|dockerfile|makefile|jenkinsfile|procfile|web\.config|.+\.config)(?:[._-]|$)/i;
const SECRET = /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{16,}|github_pat_\w{12,}|AKIA[A-Z0-9]{16}|Bearer\s+[\w._-]{8,})|(?:api[_-]?key|password|access[_-]?token|secret|authorization)["']?\s*[:=]\s*["']?[^\s'"]{8,}/i;

export function safeText(text: string): void {
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ud800-\udfff]/u.test(text) || SECRET.test(text)) {
    throw new Error("内容含凭据或非文本字符，已停止。");
  }
}

export function validatePaths(paths: string[]): void {
  if (!Array.isArray(paths) || !paths.length || paths.length > 6) throw new Error("请选择 1 到 6 个文件。");
  const seen = new Set<string>();
  for (const path of paths) {
    if (typeof path !== "string" || path.length > 180 || path.normalize("NFC") !== path ||
        !TEXT_FILE.test(path) || path.split("/").some(part =>
          !/^[\p{L}\p{N}_@-][\p{L}\p{N}\p{M}_@.()+ -]*$/u.test(part) || /[. ]$/.test(part) ||
          DEVICE.test(part) || PRIVATE.test(part) || CONTROL.test(part))) {
      throw new Error("请使用普通文本源码的相对路径，不能选择隐藏、敏感或启动配置文件。");
    }
    const key = path.toLowerCase();
    if (seen.has(key) || [...seen].some(other => key.startsWith(other + "/") || other.startsWith(key + "/"))) {
      throw new Error("文件路径重复或相互包含。");
    }
    seen.add(key);
  }
}

function readFile(root: string, path: string): string | null {
  const parts = path.split("/");
  let file = root;
  for (const [index, part] of parts.entries()) {
    file = join(file, part);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.isSymbolicLink() || realpathSync.native(file) !== file) throw new Error("不能选择链接或路径别名。");
    if (index < parts.length - 1) {
      if (!st.isDirectory()) throw new Error("文件的上级路径无效。");
      continue;
    }
    if (!st.isFile() || st.nlink !== 1 || st.size > MAX_FILE_BYTES) throw new Error("文件过大或不是独立的普通文件。");
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = fstatSync(fd);
      if (current.dev !== st.dev || current.ino !== st.ino || current.nlink !== 1 || !current.isFile() ||
          realpathSync.native(file) !== file) throw new Error("文件路径已变动。");
      const buf = Buffer.alloc(st.size + 1);
      const count = readSync(fd, buf, 0, buf.length, 0);
      if (count !== st.size) throw new Error("读取期间文件已变动。");
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf.subarray(0, count));
      safeText(text);
      return text;
    } finally {
      closeSync(fd);
    }
  }
  throw new Error("文件路径无效。");
}

export function readDelegationFiles(root: string, paths: string[]): Files {
  validatePaths(paths);
  try {
    if (!isAbsolute(root) || !lstatSync(root).isDirectory() || realpathSync.native(root) !== resolve(root)) {
      throw new Error();
    }
    const files: Files = {};
    let bytes = 0;
    for (const path of paths) {
      const text = readFile(root, path);
      bytes += Buffer.byteLength(text ?? "");
      if (bytes > MAX_SOURCE_BYTES) throw new Error();
      files[path] = text;
    }
    return files;
  } catch {
    throw new Error("请选择 UTF-8 文本，每个文件不超过 32 KiB，合计不超过 96 KiB。不能包含凭据、链接或异常路径。");
  }
}

export function validateResult(files: Files) {
  let total = 0;
  for (const text of Object.values(files)) {
    if (text === null) continue;
    safeText(text);
    const bytes = Buffer.byteLength(text);
    total += bytes;
    if (bytes > MAX_FILE_BYTES || total > MAX_SOURCE_BYTES) throw new Error("改动超出文件大小限制。");
  }
}

export function validateDelegationPaths(root: string, paths: string[]): string[] {
  const files = readDelegationFiles(root, paths);
  return paths.filter(path => files[path] !== null);
}

export function hash(text: string | null): string | null {
  return text === null ? null : createHash("sha256").update(text).digest("hex");
}

export function digests(files: Files): Files {
  return Object.fromEntries(Object.entries(files).map(([path, text]) => [path, hash(text)]));
}

export function delegationDigests(root: string, paths: string[]): Files {
  return digests(readDelegationFiles(root, paths));
}
