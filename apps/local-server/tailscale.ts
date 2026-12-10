import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface TailscaleStatus {
  installed: boolean;
  running: boolean;
  backendState: string | null;
  selfIp: string | null;
  dnsName: string | null;
  reason?: string;
}

export interface DetectTailscaleOptions {
  executablePath?: string;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
}

export const DEFAULT_TAILSCALE_PORT = 47821;

const DEFAULT_DETECT_TIMEOUT_MS = 3000;
const PAIRING_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const PAIRING_CODE_LENGTH = 8;
const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_PAIRING_CODES = 10;
const REMOTE_ACCESS_FILENAME = "remote-access.json";

export function isTailscaleIpv4(ip: string): boolean {
  if (typeof ip !== "string") return false;
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return false;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255 || String(value) !== part) {
      return false;
    }
    octets.push(value);
  }
  return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function resolveCandidateExecutables(options?: DetectTailscaleOptions): string[] {
  if (options?.executablePath) {
    return [options.executablePath];
  }
  const platform = options?.platform ?? process.platform;
  const candidates: string[] = ["tailscale"];
  if (platform === "win32") {
    const winPath = "C:\\Program Files\\Tailscale\\tailscale.exe";
    if (existsSync(winPath)) {
      candidates.push(winPath);
    }
  } else {
    for (const posixPath of ["/usr/bin/tailscale", "/opt/homebrew/bin/tailscale"]) {
      if (existsSync(posixPath)) {
        candidates.push(posixPath);
      }
    }
  }
  return candidates;
}

function runTailscaleStatusJson(
  executable: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; error: NodeJS.ErrnoException | null }> {
  return new Promise((resolveRun) => {
    try {
      execFile(
        executable,
        ["status", "--json"],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
        (error, stdout, stderr) => {
          resolveRun({
            stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
            stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
            error: error as NodeJS.ErrnoException | null,
          });
        },
      );
    } catch (error) {
      resolveRun({
        stdout: "",
        stderr: "",
        error: error as NodeJS.ErrnoException,
      });
    }
  });
}

export async function detectTailscaleStatus(options?: DetectTailscaleOptions): Promise<TailscaleStatus> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_DETECT_TIMEOUT_MS;
  const candidates = resolveCandidateExecutables(options);

  let lastNonEnoentError: string | null = null;
  let foundInstalled = false;

  for (const executable of candidates) {
    const result = await runTailscaleStatusJson(executable, timeoutMs);
    if (result.error?.code === "ENOENT") {
      continue;
    }
    foundInstalled = true;

    const raw = result.stdout.trim();
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as {
          BackendState?: unknown;
          Self?: {
            TailscaleIPs?: unknown;
            DNSName?: unknown;
          };
        };
        const backendState = typeof parsed.BackendState === "string" ? parsed.BackendState : null;
        const ips = Array.isArray(parsed.Self?.TailscaleIPs) ? parsed.Self.TailscaleIPs : [];
        const selfIp =
          ips.find((item): item is string => typeof item === "string" && isTailscaleIpv4(item)) ?? null;
        const rawDns = typeof parsed.Self?.DNSName === "string" ? parsed.Self.DNSName.trim() : "";
        const dnsName = rawDns.replace(/\.+$/, "") || null;
        const running = backendState === "Running" && selfIp !== null;
        return {
          installed: true,
          running,
          backendState,
          selfIp,
          dnsName,
          ...(running
            ? {}
            : {
                reason: backendState
                  ? `Tailscale state is ${backendState}`
                  : "Tailscale is not running",
              }),
        };
      } catch {
        lastNonEnoentError = "Failed to parse Tailscale status output";
        break;
      }
    }

    if (result.error) {
      const detail = result.stderr.trim() || result.error.message || "Tailscale status failed";
      lastNonEnoentError = detail;
      break;
    }

    lastNonEnoentError = "Empty Tailscale status output";
    break;
  }

  if (!foundInstalled) {
    return {
      installed: false,
      running: false,
      backendState: null,
      selfIp: null,
      dnsName: null,
      reason: "Tailscale CLI not found",
    };
  }

  return {
    installed: true,
    running: false,
    backendState: null,
    selfIp: null,
    dnsName: null,
    reason: lastNonEnoentError ?? "Tailscale is not running",
  };
}

function generatePairingCode(): string {
  const chars: string[] = [];
  const maxValidByte = Math.floor(256 / PAIRING_ALPHABET.length) * PAIRING_ALPHABET.length;
  while (chars.length < PAIRING_CODE_LENGTH) {
    const buf = randomBytes(16);
    for (let i = 0; i < buf.length && chars.length < PAIRING_CODE_LENGTH; i += 1) {
      const byte = buf[i];
      if (byte < maxValidByte) {
        chars.push(PAIRING_ALPHABET[byte % PAIRING_ALPHABET.length]);
      }
    }
  }
  return chars.join("");
}

export class OneTimePairingStore {
  private readonly codes = new Map<string, number>();

  private purgeExpired(now: number): void {
    for (const [code, expiresAt] of this.codes.entries()) {
      if (now >= expiresAt) {
        this.codes.delete(code);
      }
    }
  }

  issue(ttlMs = DEFAULT_PAIRING_TTL_MS): { code: string; expiresAt: number } {
    const now = Date.now();
    this.purgeExpired(now);

    let code = generatePairingCode();
    while (this.codes.has(code)) {
      code = generatePairingCode();
    }

    const expiresAt = now + ttlMs;
    this.codes.set(code, expiresAt);

    while (this.codes.size > MAX_ACTIVE_PAIRING_CODES) {
      const oldest = this.codes.keys().next().value;
      if (oldest === undefined) break;
      this.codes.delete(oldest);
    }

    return { code, expiresAt };
  }

  redeem(code: string): boolean {
    if (typeof code !== "string") return false;
    const normalized = code.trim().toUpperCase();
    if (!normalized) return false;

    const now = Date.now();
    this.purgeExpired(now);

    const expiresAt = this.codes.get(normalized);
    if (expiresAt === undefined) {
      return false;
    }
    this.codes.delete(normalized);
    return now < expiresAt;
  }
}

export interface StoredPairedDevice {
  id: string;
  label: string;
  tokenHash: string;
  createdAt: string;
}

export interface PublicPairedDevice {
  id: string;
  label: string;
  createdAt: string;
}

export interface PersistedRemoteAccessState {
  version: 1;
  enabled: boolean;
  port: number;
  pairedDevices: StoredPairedDevice[];
}

export interface RemoteAccessConfigView {
  enabled: boolean;
  port: number;
  pairedDeviceCount: number;
  pairedDevices: PublicPairedDevice[];
}

export interface IssuedDeviceToken {
  id: string;
  token: string;
  label: string;
  createdAt: string;
}

export interface RemoteAccessStoreOptions {
  dataRoot?: string | null;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isValidPortNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 65535;
}

function createDefaultRemoteAccessState(): PersistedRemoteAccessState {
  return {
    version: 1,
    enabled: false,
    port: DEFAULT_TAILSCALE_PORT,
    pairedDevices: [],
  };
}

function normalizePersistedRemoteAccessState(raw: unknown): PersistedRemoteAccessState {
  const fallback = createDefaultRemoteAccessState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return fallback;
  }
  const obj = raw as Record<string, unknown>;
  const enabled = typeof obj.enabled === "boolean" ? obj.enabled : false;
  const port = isValidPortNumber(obj.port) ? obj.port : DEFAULT_TAILSCALE_PORT;
  const pairedDevices: StoredPairedDevice[] = [];
  if (Array.isArray(obj.pairedDevices)) {
    for (const item of obj.pairedDevices) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (
        typeof rec.id === "string" &&
        rec.id.trim().length > 0 &&
        typeof rec.label === "string" &&
        typeof rec.tokenHash === "string" &&
        /^[0-9a-f]{64}$/i.test(rec.tokenHash) &&
        typeof rec.createdAt === "string"
      ) {
        pairedDevices.push({
          id: rec.id,
          label: rec.label,
          tokenHash: rec.tokenHash.toLowerCase(),
          createdAt: rec.createdAt,
        });
      }
    }
  }
  return {
    version: 1,
    enabled,
    port,
    pairedDevices,
  };
}

export class RemoteAccessStore {
  private readonly dataRoot: string | null;
  private state: PersistedRemoteAccessState;

  constructor(options?: RemoteAccessStoreOptions) {
    const envRoot = process.env.PA_DESKTOP_DATA_ROOT?.trim() || null;
    this.dataRoot =
      options && "dataRoot" in options ? (options.dataRoot?.trim() || null) : envRoot;
    this.state = this.loadFromDisk();
  }

  private filePath(): string | null {
    if (!this.dataRoot) return null;
    return join(this.dataRoot, REMOTE_ACCESS_FILENAME);
  }

  private loadFromDisk(): PersistedRemoteAccessState {
    const path = this.filePath();
    if (!path || !existsSync(path)) {
      return createDefaultRemoteAccessState();
    }
    try {
      const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(text) as unknown;
      return normalizePersistedRemoteAccessState(parsed);
    } catch {
      return createDefaultRemoteAccessState();
    }
  }

  private persist(): void {
    const path = this.filePath();
    if (!path || !this.dataRoot) return;
    mkdirSync(this.dataRoot, { recursive: true });
    const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(this.state, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmpPath, path);
  }

  getConfig(): RemoteAccessConfigView {
    return {
      enabled: this.state.enabled,
      port: this.state.port,
      pairedDeviceCount: this.state.pairedDevices.length,
      pairedDevices: this.state.pairedDevices.map(({ id, label, createdAt }) => ({
        id,
        label,
        createdAt,
      })),
    };
  }

  setEnabled(enabled: boolean, port?: number): void {
    this.state.enabled = Boolean(enabled);
    if (isValidPortNumber(port)) {
      this.state.port = port;
    }
    this.persist();
  }

  issueDeviceToken(label = "Mobile"): IssuedDeviceToken {
    const id = randomUUID();
    const token = randomBytes(32).toString("hex");
    const tokenHash = sha256Hex(token);
    const createdAt = new Date().toISOString();
    const cleanLabel = label.trim() || "Mobile";
    this.state.pairedDevices.push({
      id,
      label: cleanLabel,
      tokenHash,
      createdAt,
    });
    this.persist();
    return { id, token, label: cleanLabel, createdAt };
  }

  isValidDeviceToken(candidate: string): boolean {
    if (typeof candidate !== "string" || candidate.length === 0) return false;
    if (this.state.pairedDevices.length === 0) return false;
    const candidateHashBuf = Buffer.from(sha256Hex(candidate), "hex");
    let matched = false;
    for (const device of this.state.pairedDevices) {
      const expectedHashBuf = Buffer.from(device.tokenHash, "hex");
      if (
        expectedHashBuf.length === candidateHashBuf.length &&
        timingSafeEqual(expectedHashBuf, candidateHashBuf)
      ) {
        matched = true;
      }
    }
    return matched;
  }

  revokeAllDevices(): { revokedCount: number } {
    const revokedCount = this.state.pairedDevices.length;
    this.state.pairedDevices = [];
    this.persist();
    return { revokedCount };
  }
}
