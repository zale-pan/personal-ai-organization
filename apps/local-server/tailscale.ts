import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";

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

const DEFAULT_DETECT_TIMEOUT_MS = 3000;
const PAIRING_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const PAIRING_CODE_LENGTH = 8;
const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;
const MAX_ACTIVE_PAIRING_CODES = 10;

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
