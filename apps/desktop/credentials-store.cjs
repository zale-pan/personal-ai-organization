"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const CREDENTIALS_SCHEMA_VERSION = 1;
const CREDENTIALS_FILENAME = "credentials.enc.json";
const ALLOWED_BACKENDS = new Set(["openai-api", "deepseek-api"]);
const PAIR_PREFIX = "atelier:provider:v1:";

function maskApiKey(key) {
  if (typeof key !== "string") return null;
  const trimmed = key.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 8) return "***";
  const suffix = trimmed.slice(-4);
  if (trimmed.startsWith("sk-")) {
    return `sk-***${suffix}`;
  }
  return `${trimmed.slice(0, 3)}***${suffix}`;
}

function validateBaseUrl(raw) {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string") {
    return { ok: false, value: null, message: "Base URL 必须是字符串或空值" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, value: null, message: "Base URL 格式无效" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, value: null, message: `Base URL 不支持协议 '${parsed.protocol}'，仅允许 http:// 或 https://` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, value: null, message: "Base URL 不能包含内嵌用户名或密码" };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, value: null, message: "Base URL 不能包含查询参数或锚点" };
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, "");
  return { ok: true, value: `${parsed.origin}${trimmedPath}` };
}

function validateCredentialSaveRequest(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid credential payload" };
  }
  const backend = typeof payload.backend === "string" ? payload.backend.trim() : "";
  if (!ALLOWED_BACKENDS.has(backend)) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "backend must be 'openai-api' or 'deepseek-api'" };
  }
  const hasApiKey = "apiKey" in payload && payload.apiKey !== undefined;
  const hasBaseUrl = "baseUrl" in payload && payload.baseUrl !== undefined;
  if (!hasApiKey && !hasBaseUrl) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "apiKey or baseUrl is required" };
  }
  let apiKey;
  if (hasApiKey) {
    if (typeof payload.apiKey !== "string") {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "apiKey must be a string" };
    }
    const trimmed = payload.apiKey.trim();
    if (trimmed) {
      apiKey = trimmed;
    } else if (!hasBaseUrl) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "apiKey cannot be empty" };
    }
  }
  let baseUrl;
  if (hasBaseUrl) {
    const check = validateBaseUrl(payload.baseUrl);
    if (!check.ok) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: check.message };
    }
    baseUrl = check.value;
  }
  return {
    ok: true,
    backend,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(hasBaseUrl ? { baseUrl } : {}),
    hasBaseUrl,
  };
}

function validateCredentialClearRequest(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "invalid credential clear payload" };
  }
  const backend = typeof payload.backend === "string" ? payload.backend.trim() : "";
  if (!ALLOWED_BACKENDS.has(backend)) {
    return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "backend must be 'openai-api' or 'deepseek-api'" };
  }
  return { ok: true, backend };
}

class DesktopCredentialsStore {
  constructor(options = {}) {
    const dataRoot = typeof options === "string" ? options : options.dataRoot;
    if (!dataRoot || typeof dataRoot !== "string") {
      throw new Error("dataRoot is required for DesktopCredentialsStore");
    }
    this.dataRoot = path.resolve(dataRoot);
    this.filePath = path.join(this.dataRoot, CREDENTIALS_FILENAME);
    this.safeStorage = typeof options === "object" && options ? options.safeStorage ?? null : null;
    this.entries = {};
    this.load();
  }

  isEncryptionAvailable() {
    return Boolean(
      this.safeStorage &&
      typeof this.safeStorage.isEncryptionAvailable === "function" &&
      typeof this.safeStorage.encryptString === "function" &&
      typeof this.safeStorage.decryptString === "function" &&
      this.safeStorage.isEncryptionAvailable(),
    );
  }

  load() {
    this.entries = {};
    if (!fs.existsSync(this.filePath)) return;
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || parsed.version !== CREDENTIALS_SCHEMA_VERSION) {
        return;
      }
      if (!parsed.entries || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) {
        return;
      }
      for (const backend of ALLOWED_BACKENDS) {
        const entry = parsed.entries[backend];
        if (!entry || typeof entry !== "object") continue;
        const apiKeyEnc = typeof entry.apiKeyEnc === "string" && entry.apiKeyEnc.trim() ? entry.apiKeyEnc.trim() : null;
        const baseUrl = typeof entry.baseUrl === "string" && entry.baseUrl.trim() ? entry.baseUrl.trim() : null;
        const updatedAt = typeof entry.updatedAt === "string" ? entry.updatedAt : null;
        if (apiKeyEnc || baseUrl) {
          this.entries[backend] = {
            ...(apiKeyEnc ? { apiKeyEnc } : {}),
            ...(baseUrl ? { baseUrl } : {}),
            ...(updatedAt ? { updatedAt } : {}),
          };
        }
      }
    } catch {
      this.entries = {};
    }
  }

  persistAtomic() {
    fs.mkdirSync(this.dataRoot, { recursive: true });
    const tmpPath = path.join(
      this.dataRoot,
      `${CREDENTIALS_FILENAME}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`,
    );
    const payload = JSON.stringify(
      {
        version: CREDENTIALS_SCHEMA_VERSION,
        entries: this.entries,
      },
      null,
      2,
    );
    try {
      fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
      try {
        fs.chmodSync(tmpPath, 0o600);
      } catch {
        // chmod may be a no-op on Windows
      }
      fs.renameSync(tmpPath, this.filePath);
      return { ok: true };
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore temp cleanup failure
      }
      return {
        ok: false,
        code: "DESKTOP_CREDENTIALS_WRITE_FAILED",
        message: err instanceof Error ? err.message : "failed to persist encrypted credentials",
      };
    }
  }

  decryptEntryKey(entry, backend) {
    if (!entry || typeof entry.apiKeyEnc !== "string" || !entry.apiKeyEnc) return null;
    if (!this.isEncryptionAvailable()) return null;
    try {
      const buf = Buffer.from(entry.apiKeyEnc, "base64");
      const plain = this.safeStorage.decryptString(buf);
      if (typeof plain !== "string" || !plain.trim()) return null;
      // Legacy entries encrypted just the key. New entries bind it to the
      // provider and normalized destination inside the same protected value.
      if (!plain.startsWith(PAIR_PREFIX)) return plain.trim();
      const pair = JSON.parse(plain.slice(PAIR_PREFIX.length));
      if (pair.backend !== backend || pair.baseUrl !== (entry.baseUrl ?? null)) return null;
      return typeof pair.apiKey === "string" && pair.apiKey.trim() ? pair.apiKey.trim() : null;
    } catch {
      return null;
    }
  }

  getStatus() {
    const encryptionAvailable = this.isEncryptionAvailable();
    const credentials = {};
    for (const backend of ALLOWED_BACKENDS) {
      const entry = this.entries[backend];
      const plainKey = entry ? this.decryptEntryKey(entry, backend) : null;
      const hasEncryptedKey = Boolean(entry && entry.apiKeyEnc);
      credentials[backend] = {
        configured: Boolean(plainKey || (hasEncryptedKey && !encryptionAvailable)),
        maskedKey: plainKey ? maskApiKey(plainKey) : hasEncryptedKey ? "***" : null,
        baseUrl: entry && typeof entry.baseUrl === "string" ? entry.baseUrl : null,
        updatedAt: entry && typeof entry.updatedAt === "string" ? entry.updatedAt : null,
      };
    }
    return {
      ok: true,
      encryptionAvailable,
      credentials,
    };
  }

  save(payload) {
    const valid = validateCredentialSaveRequest(payload);
    if (!valid.ok) return valid;

    if (!this.isEncryptionAvailable()) {
      return {
        ok: false,
        code: "DESKTOP_ENCRYPTION_UNAVAILABLE",
        message: "当前系统安全存储（safeStorage）不可用，已拒绝将 API Key 写入磁盘。",
      };
    }

    const prev = this.entries[valid.backend] ? { ...this.entries[valid.backend] } : {};
    const next = { ...prev };
    const destination = valid.hasBaseUrl ? valid.baseUrl : (prev.baseUrl ?? null);
    if (!valid.apiKey && destination !== (prev.baseUrl ?? null)) {
      return {
        ok: false,
        code: "DESKTOP_INVALID_INPUT",
        message: "更换模型地址时，请同时填写与新地址配对的 API Key。",
      };
    }

    if (valid.apiKey !== undefined) {
      let encrypted;
      try {
        encrypted = this.safeStorage.encryptString(PAIR_PREFIX + JSON.stringify({
          backend: valid.backend, baseUrl: destination, apiKey: valid.apiKey,
        }));
      } catch {
        return {
          ok: false,
          code: "DESKTOP_ENCRYPTION_UNAVAILABLE",
          message: "系统安全存储无法加密此凭据。",
        };
      }
      next.apiKeyEnc = Buffer.from(encrypted).toString("base64");
    } else if (!next.apiKeyEnc) {
      return {
        ok: false,
        code: "DESKTOP_INVALID_INPUT",
        message: "apiKey is required when saving a new credential",
      };
    }

    if (valid.hasBaseUrl) {
      if (valid.baseUrl) {
        next.baseUrl = valid.baseUrl;
      } else {
        delete next.baseUrl;
      }
    }
    next.updatedAt = new Date().toISOString();

    const prevSnapshot = this.entries[valid.backend];
    this.entries[valid.backend] = next;
    const saved = this.persistAtomic();
    if (!saved.ok) {
      if (prevSnapshot === undefined) {
        delete this.entries[valid.backend];
      } else {
        this.entries[valid.backend] = prevSnapshot;
      }
      return saved;
    }
    return this.getStatus();
  }

  clear(backendOrPayload) {
    const backend =
      typeof backendOrPayload === "string"
        ? backendOrPayload.trim()
        : backendOrPayload && typeof backendOrPayload.backend === "string"
          ? backendOrPayload.backend.trim()
          : "";
    if (!ALLOWED_BACKENDS.has(backend)) {
      return { ok: false, code: "DESKTOP_INVALID_INPUT", message: "backend must be 'openai-api' or 'deepseek-api'" };
    }
    const prevSnapshot = this.entries[backend];
    delete this.entries[backend];
    const saved = this.persistAtomic();
    if (!saved.ok) {
      if (prevSnapshot !== undefined) {
        this.entries[backend] = prevSnapshot;
      }
      return saved;
    }
    return this.getStatus();
  }

  resolveEnvOverrides() {
    const env = {};
    const secrets = [];
    const mapping = [
      { backend: "openai-api", keyEnv: "OPENAI_API_KEY", baseEnv: "OPENAI_API_BASE_URL" },
      { backend: "deepseek-api", keyEnv: "DEEPSEEK_API_KEY", baseEnv: "DEEPSEEK_API_BASE_URL" },
    ];
    for (const item of mapping) {
      const entry = this.entries[item.backend];
      if (!entry) continue;
      const plainKey = this.decryptEntryKey(entry, item.backend);
      if (plainKey) {
        env[item.keyEnv] = plainKey;
        secrets.push(plainKey);
        if (typeof entry.baseUrl === "string" && entry.baseUrl.trim()) {
          env[item.baseEnv] = entry.baseUrl.trim();
        }
      }
    }
    return { env, secrets };
  }
}

module.exports = {
  DesktopCredentialsStore,
  CREDENTIALS_SCHEMA_VERSION,
  CREDENTIALS_FILENAME,
  ALLOWED_BACKENDS,
  maskApiKey,
  validateBaseUrl,
  validateCredentialSaveRequest,
  validateCredentialClearRequest,
};
