import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { autoDiscoverAndProbeHostBackends, hostCapabilities } from "../../apps/local-server/routes/backends.ts";
import type { WorkspaceHost } from "../../apps/local-server/http-utils.ts";
import { discoverInstalledCli } from "../../packages/execution/cli-discovery.ts";
import { normalizeCodexOptions, resolveCodexConfigFromEnv } from "../../packages/execution/codex-backend.ts";
import { DEFAULT_CODEX_MODEL } from "../../packages/execution/role-backends.ts";
import { createTempTestDir } from "./test-root.ts";

function fakeCliFilename(kind: "codex" | "agy" | "dsh"): string {
  return process.platform === "win32" ? `${kind}.cmd` : kind;
}

test("discoverInstalledCli finds executables in extraDirs, PATH, common_dir, and respects env override precedence", () => {
  const dir = createTempTestDir("pa-cli-discovery-");
  try {
    const extraDir = join(dir, "extra-bin");
    const pathDir = join(dir, "path-bin");
    const envDir = join(dir, "env-bin");
    const appDataDir = join(dir, "appdata");
    const npmDir = join(appDataDir, "npm");
    const localAppDataDir = join(dir, "localappdata");
    const agyNestedDir = join(localAppDataDir, "Programs", "Antigravity", "resources", "app", "bin");

    mkdirSync(extraDir, { recursive: true });
    mkdirSync(pathDir, { recursive: true });
    mkdirSync(envDir, { recursive: true });
    mkdirSync(npmDir, { recursive: true });
    mkdirSync(agyNestedDir, { recursive: true });

    const extraCodex = join(extraDir, fakeCliFilename("codex"));
    const pathCodex = join(pathDir, fakeCliFilename("codex"));
    const envCodex = join(envDir, fakeCliFilename("codex"));
    const npmCodex = join(npmDir, fakeCliFilename("codex"));
    const nestedAgy = join(agyNestedDir, fakeCliFilename("agy"));

    writeFileSync(extraCodex, "@echo off\r\necho codex-cli 0.200.0\r\n", "utf8");
    writeFileSync(pathCodex, "@echo off\r\necho codex-cli 0.200.0\r\n", "utf8");
    writeFileSync(envCodex, "@echo off\r\necho codex-cli 0.200.0\r\n", "utf8");
    writeFileSync(npmCodex, "@echo off\r\necho codex-cli 0.200.0\r\n", "utf8");
    writeFileSync(nestedAgy, "@echo off\r\necho agy 1.4.12\r\n", "utf8");

    // 1. Discover in extraDirs when PATH lookup is skipped
    const fromExtra = discoverInstalledCli("codex", {
      env: {},
      extraDirs: [extraDir],
      skipPathLookup: true,
    });
    assert.equal(fromExtra.found, true);
    assert.equal(fromExtra.source, "common_dir");
    assert.equal(fromExtra.executable, resolve(extraCodex));
    assert.ok(fromExtra.searchedDirs >= 1);

    // 2. PATH takes precedence over extraDirs
    const fromPath = discoverInstalledCli("codex", {
      env: { PATH: pathDir },
      extraDirs: [extraDir],
    });
    assert.equal(fromPath.found, true);
    assert.equal(fromPath.source, "path");
    assert.equal(fromPath.executable, resolve(pathCodex));

    // 3. Explicit env var takes precedence over PATH and extraDirs
    const fromEnv = discoverInstalledCli("codex", {
      env: {
        PA_CODEX_EXECUTABLE: envCodex,
        PATH: pathDir,
      },
      extraDirs: [extraDir],
    });
    assert.equal(fromEnv.found, true);
    assert.equal(fromEnv.source, "env");
    assert.equal(fromEnv.executable, resolve(envCodex));
    assert.equal(fromEnv.searchedDirs, 0);

    // 4. Common dir discovery via APPDATA\npm and LOCALAPPDATA\Programs\Antigravity\resources\app\bin
    const fromAppData = discoverInstalledCli("codex", {
      env: { APPDATA: appDataDir },
      skipPathLookup: true,
    });
    assert.equal(fromAppData.found, true);
    assert.equal(fromAppData.source, "common_dir");
    assert.equal(fromAppData.executable, resolve(npmCodex));

    const fromPrograms = discoverInstalledCli("agy", {
      env: { LOCALAPPDATA: localAppDataDir },
      skipPathLookup: true,
    });
    assert.equal(fromPrograms.found, true);
    assert.equal(fromPrograms.source, "common_dir");
    assert.equal(fromPrograms.executable, resolve(nestedAgy));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("discoverInstalledCli finds codex in .codex/.sandbox-bin, .plugin-appserver, vscode extension, and pnpm/bin", () => {
  const dir = createTempTestDir("pa-codex-extra-dirs-");
  try {
    // 1. %USERPROFILE%\.codex\.sandbox-bin
    const homeSandbox = join(dir, "home-sandbox");
    const sandboxBin = join(homeSandbox, ".codex", ".sandbox-bin");
    mkdirSync(sandboxBin, { recursive: true });
    const sandboxCodex = join(sandboxBin, fakeCliFilename("codex"));
    writeFileSync(sandboxCodex, "@echo off\r\necho codex-cli 0.171.0-alpha.13\r\n", "utf8");

    const fromSandbox = discoverInstalledCli("codex", {
      env: { USERPROFILE: homeSandbox },
      skipPathLookup: true,
    });
    assert.equal(fromSandbox.found, true);
    assert.equal(fromSandbox.source, "common_dir");
    assert.equal(fromSandbox.executable, resolve(sandboxCodex));

    // 2. %USERPROFILE%\.codex\plugins\.plugin-appserver
    const homePlugin = join(dir, "home-plugin");
    const pluginBin = join(homePlugin, ".codex", "plugins", ".plugin-appserver");
    mkdirSync(pluginBin, { recursive: true });
    const pluginCodex = join(pluginBin, fakeCliFilename("codex"));
    writeFileSync(pluginCodex, "@echo off\r\necho codex-cli 0.171.0\r\n", "utf8");

    const fromPlugin = discoverInstalledCli("codex", {
      env: { USERPROFILE: homePlugin },
      skipPathLookup: true,
    });
    assert.equal(fromPlugin.found, true);
    assert.equal(fromPlugin.source, "common_dir");
    assert.equal(fromPlugin.executable, resolve(pluginCodex));

    // 3. %USERPROFILE%\.vscode\extensions\openai.chatgpt-*\bin\windows-x86_64
    const homeVscode = join(dir, "home-vscode");
    const vscodeBin = join(homeVscode, ".vscode", "extensions", "openai.chatgpt-0.5.12-win32-x64", "bin", "windows-x86_64");
    mkdirSync(vscodeBin, { recursive: true });
    const vscodeCodex = join(vscodeBin, fakeCliFilename("codex"));
    writeFileSync(vscodeCodex, "@echo off\r\necho codex-cli 0.171.0\r\n", "utf8");

    const fromVscode = discoverInstalledCli("codex", {
      env: { USERPROFILE: homeVscode },
      skipPathLookup: true,
    });
    assert.equal(fromVscode.found, true);
    assert.equal(fromVscode.source, "common_dir");
    assert.equal(fromVscode.executable, resolve(vscodeCodex));

    // 4. %LOCALAPPDATA%\pnpm\bin (for all CLIs)
    const localAppData = join(dir, "localappdata-pnpm");
    const pnpmBin = join(localAppData, "pnpm", "bin");
    mkdirSync(pnpmBin, { recursive: true });
    const pnpmDsh = join(pnpmBin, fakeCliFilename("dsh"));
    writeFileSync(pnpmDsh, "@echo off\r\necho dsh 1.0.0\r\n", "utf8");

    const fromPnpm = discoverInstalledCli("dsh", {
      env: { LOCALAPPDATA: localAppData },
      skipPathLookup: true,
    });
    assert.equal(fromPnpm.found, true);
    assert.equal(fromPnpm.source, "common_dir");
    assert.equal(fromPnpm.executable, resolve(pnpmDsh));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("discoverInstalledCli returns found: false cleanly when executable is missing", () => {
  const dir = createTempTestDir("pa-cli-missing-");
  try {
    const nonexistent = join(dir, "does-not-exist", "bin");
    const result = discoverInstalledCli("dsh", {
      env: {
        PA_DSH_EXECUTABLE: join(nonexistent, fakeCliFilename("dsh")),
        APPDATA: join(nonexistent, "appdata"),
        LOCALAPPDATA: join(nonexistent, "localappdata"),
        USERPROFILE: join(nonexistent, "home"),
      },
      extraDirs: [dir, nonexistent],
      skipPathLookup: true,
    });
    assert.equal(result.found, false);
    assert.equal(result.executable, null);
    assert.equal(result.source, "none");
    assert.ok(result.searchedDirs >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("resolveCodexConfigFromEnv works with only PA_CODEX_EXECUTABLE and normalizeCodexOptions allows optional expectedVersion", () => {
  const dir = createTempTestDir("pa-codex-env-");
  try {
    const exePath = join(dir, fakeCliFilename("codex"));

    // Absent PA_CODEX_EXECUTABLE returns null
    assert.equal(resolveCodexConfigFromEnv({}), null);
    assert.equal(resolveCodexConfigFromEnv({ PA_CODEX_EXECUTABLE: "relative/codex" }), null);

    // Only PA_CODEX_EXECUTABLE set -> defaults model and leaves expectedVersion null
    const minimal = resolveCodexConfigFromEnv({ PA_CODEX_EXECUTABLE: exePath });
    assert.deepEqual(minimal, {
      executable: exePath,
      expectedVersion: null,
      model: DEFAULT_CODEX_MODEL,
    });

    // Explicit expectedVersion and model still respected
    const full = resolveCodexConfigFromEnv({
      PA_CODEX_EXECUTABLE: exePath,
      PA_CODEX_EXPECTED_VERSION: "codex-cli 0.199.0",
      PA_CODEX_MODEL: "gpt-5.4-codex",
    });
    assert.deepEqual(full, {
      executable: exePath,
      expectedVersion: "0.199.0",
      model: "gpt-5.4-codex",
    });

    // normalizeCodexOptions accepts omitted/null expectedVersion and omitted model
    const normalized = normalizeCodexOptions({ executable: exePath });
    assert.equal(normalized.executable, exePath);
    assert.equal(normalized.expectedVersion, null);
    assert.equal(normalized.model, DEFAULT_CODEX_MODEL);

    // Still rejects explicit invalid model
    assert.throws(() => normalizeCodexOptions({ executable: exePath, model: "" }), /codex model/);
    assert.throws(() => normalizeCodexOptions({ executable: exePath, model: "x".repeat(129) }), /codex model/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

test("autoDiscoverAndProbeHostBackends never overrides explicit null configs and hostCapabilities populates status metadata", async () => {
  const host: WorkspaceHost = {
    store: null,
    codexConfig: null,
    agyConfig: null,
    openAiApiConfig: { env: {} },
    deepSeekApiConfig: { env: {} },
  };

  let changedCalls = 0;
  await autoDiscoverAndProbeHostBackends(host, () => {
    changedCalls += 1;
  });

  assert.equal(changedCalls, 1);
  assert.equal(host.codexConfig, null);
  assert.equal(host.agyConfig, null);

  const caps = hostCapabilities(host);
  const codexCap = caps.find((c) => c.id === "codex-app-server");
  assert.ok(codexCap);
  assert.equal(codexCap.statusKind, "not_installed");
  assert.equal(codexCap.actionHint, "npm i -g @openai/codex");

  const openaiCap = caps.find((c) => c.id === "openai-api");
  assert.ok(openaiCap);
  assert.equal(openaiCap.statusKind, "unconfigured");
  assert.ok(openaiCap.actionHint);
});
