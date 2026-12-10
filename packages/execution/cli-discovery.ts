import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

export type CliKind = "codex" | "agy" | "dsh";

export type CliDiscoverySource = "env" | "path" | "common_dir" | "none";

export interface CliDiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  extraDirs?: string[];
  skipPathLookup?: boolean;
}

export interface CliDiscoveryResult {
  found: boolean;
  executable: string | null;
  source: CliDiscoverySource;
  searchedDirs: number;
}

const ENV_VAR_BY_KIND: Record<CliKind, string> = {
  codex: "PA_CODEX_EXECUTABLE",
  agy: "PA_AGY_EXECUTABLE",
  dsh: "PA_DSH_EXECUTABLE",
};

const PROGRAMS_SUBDIR_KEYWORDS = ["codex", "antigravity", "agy", "dsh", "deepseek"] as const;

function isExistingFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function safeListSubdirectories(dirPath: string): string[] {
  try {
    if (!existsSync(dirPath)) return [];
    const entries = readdirSync(dirPath, { withFileTypes: true });
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        subdirs.push(entry.name);
      }
    }
    return subdirs;
  } catch {
    return [];
  }
}

function candidateFilenamesFor(kind: CliKind): string[] {
  if (process.platform === "win32") {
    return [`${kind}.exe`, `${kind}.cmd`, `${kind}.bat`, kind];
  }
  return [kind];
}

function normalizeDirKey(dirPath: string): string {
  const resolved = resolve(dirPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function parsePathDirs(env: NodeJS.ProcessEnv): string[] {
  const rawParts: string[] = [];
  if (typeof env.PATH === "string" && env.PATH.trim()) {
    rawParts.push(env.PATH);
  }
  if (typeof env.Path === "string" && env.Path.trim() && env.Path !== env.PATH) {
    rawParts.push(env.Path);
  }
  const dirs: string[] = [];
  for (const part of rawParts) {
    for (const segment of part.split(delimiter)) {
      const cleaned = segment.trim().replace(/^"+|"+$/g, "").trim();
      if (cleaned && cleaned !== ".") {
        dirs.push(cleaned);
      }
    }
  }
  return dirs;
}

function buildCommonDirs(
  kind: CliKind,
  env: NodeJS.ProcessEnv,
  useProcessFallback: boolean,
  extraDirs?: string[],
): string[] {
  const dirs: string[] = [];

  if (Array.isArray(extraDirs)) {
    for (const dir of extraDirs) {
      if (typeof dir === "string" && dir.trim()) {
        dirs.push(dir.trim());
      }
    }
  }

  const appData = env.APPDATA?.trim() ?? "";
  if (appData) {
    dirs.push(join(appData, "npm"));
  }

  try {
    const nodeBinDir = dirname(process.execPath);
    if (nodeBinDir) {
      dirs.push(nodeBinDir);
    }
  } catch {
    /* ignore */
  }

  const userProfile =
    env.USERPROFILE?.trim() ||
    env.HOME?.trim() ||
    (useProcessFallback ? homedir() : "");
  if (userProfile) {
    if (kind === "codex") {
      dirs.push(join(userProfile, ".codex", "plugins", ".plugin-appserver"));
      dirs.push(join(userProfile, ".codex", ".sandbox-bin"));
      const vscodeExtDir = join(userProfile, ".vscode", "extensions");
      const chatgptExts = safeListSubdirectories(vscodeExtDir)
        .filter((subdir) => subdir.toLowerCase().startsWith("openai.chatgpt-"))
        .sort()
        .reverse();
      for (const subdir of chatgptExts) {
        dirs.push(join(vscodeExtDir, subdir, "bin", "windows-x86_64"));
      }
    }
    dirs.push(join(userProfile, ".local", "bin"));
    dirs.push(join(userProfile, ".cargo", "bin"));
    dirs.push(join(userProfile, "scoop", "shims"));
  }

  const localAppData = env.LOCALAPPDATA?.trim() ?? "";
  if (localAppData) {
    dirs.push(join(localAppData, "pnpm", "bin"));
    dirs.push(join(localAppData, "Microsoft", "WinGet", "Links"));
    const programsDir = join(localAppData, "Programs");
    dirs.push(programsDir);
    for (const subdir of safeListSubdirectories(programsDir)) {
      const lower = subdir.toLowerCase();
      if (PROGRAMS_SUBDIR_KEYWORDS.some((kw) => lower.includes(kw))) {
        const base = join(programsDir, subdir);
        dirs.push(base);
        dirs.push(join(base, "bin"));
        dirs.push(join(base, "resources", "app", "bin"));
      }
    }
  }

  return dirs;
}

function scanDirectoryForCli(dirPath: string, candidates: readonly string[]): string | null {
  for (const name of candidates) {
    const candidate = join(dirPath, name);
    if (isExistingFile(candidate)) {
      try {
        return resolve(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return null;
}

export function discoverInstalledCli(
  kind: CliKind,
  options?: CliDiscoveryOptions,
): CliDiscoveryResult {
  const useProcessFallback = options?.env === undefined;
  const env: NodeJS.ProcessEnv = options?.env ?? process.env;
  const candidates = candidateFilenamesFor(kind);

  // 1. Explicit environment variable override
  const envKey = ENV_VAR_BY_KIND[kind];
  const explicit = typeof env[envKey] === "string" ? env[envKey]!.trim() : "";
  if (explicit && isExistingFile(explicit)) {
    return {
      found: true,
      executable: resolve(explicit),
      source: "env",
      searchedDirs: 0,
    };
  }

  const seenDirs = new Set<string>();
  let searchedDirs = 0;

  // 2. PATH lookup
  if (!options?.skipPathLookup) {
    for (const dir of parsePathDirs(env)) {
      let key: string;
      try {
        key = normalizeDirKey(dir);
      } catch {
        continue;
      }
      if (seenDirs.has(key)) continue;
      seenDirs.add(key);
      searchedDirs += 1;
      const match = scanDirectoryForCli(dir, candidates);
      if (match) {
        return {
          found: true,
          executable: match,
          source: "path",
          searchedDirs,
        };
      }
    }
  }

  // 3. Common installation directories (+ extraDirs)
  const commonDirs = buildCommonDirs(kind, env, useProcessFallback, options?.extraDirs);
  for (const dir of commonDirs) {
    let key: string;
    try {
      key = normalizeDirKey(dir);
    } catch {
      continue;
    }
    if (seenDirs.has(key)) continue;
    seenDirs.add(key);
    searchedDirs += 1;
    const match = scanDirectoryForCli(dir, candidates);
    if (match) {
      return {
        found: true,
        executable: match,
        source: "common_dir",
        searchedDirs,
      };
    }
  }

  return {
    found: false,
    executable: null,
    source: "none",
    searchedDirs,
  };
}
