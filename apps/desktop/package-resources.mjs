import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createBuildConfig } = require("./build-config.cjs");

const projectRoot = path.resolve(import.meta.dirname, "..", "..");
const defaultScratch = path.join(projectRoot, ".agent-local");
const toolsRoot = path.resolve(process.env.PA_DESKTOP_TOOLS_ROOT || projectRoot);
const outputRoot = path.resolve(process.env.PA_DESKTOP_OUTPUT_ROOT || path.join(defaultScratch, "desktop-dist"));
const webDistRoot = path.resolve(process.env.PA_WEB_DIST_ROOT || path.join(projectRoot, "dist"));
const nodeRuntimeRoot = path.resolve(process.env.PA_NODE_RUNTIME_ROOT || path.dirname(process.execPath));
const stagingRoot = path.join(outputRoot, "_staging");

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function copyFileChecked(src, dest) {
  if (!fs.existsSync(src)) {
    throw new Error(`Required resource missing: ${src}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyTreeFiltered(srcDir, destDir, predicate) {
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Required directory missing: ${srcDir}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".personal-agent" || entry.name === "dist") continue;
      copyTreeFiltered(srcPath, destPath, predicate);
    } else if (entry.isFile() && (!predicate || predicate(srcPath, entry.name))) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function listFilesRecursive(dir, baseDir = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(abs, baseDir));
    } else if (entry.isFile()) {
      const stat = fs.statSync(abs);
      results.push({
        relativePath: path.relative(baseDir, abs).replace(/\\/g, "/"),
        bytes: stat.size,
        sha256: sha256File(abs),
      });
    }
  }
  return results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

if (!fs.existsSync(path.join(webDistRoot, "index.html"))) {
  throw new Error(`Web dist not built at ${webDistRoot}; run vite build first.`);
}

const nodeExeSrc = path.join(nodeRuntimeRoot, "node.exe");
const nodeLicenseSrc = path.join(nodeRuntimeRoot, "LICENSE");
if (!fs.existsSync(nodeExeSrc)) {
  throw new Error(`Node runtime executable missing: ${nodeExeSrc}`);
}

fs.rmSync(stagingRoot, { recursive: true, force: true });
fs.mkdirSync(stagingRoot, { recursive: true });

// 1. Stage bundled Node runtime + license
copyFileChecked(nodeExeSrc, path.join(stagingRoot, "runtime", "node.exe"));
if (fs.existsSync(nodeLicenseSrc)) {
  copyFileChecked(nodeLicenseSrc, path.join(stagingRoot, "runtime", "LICENSE"));
}

// 2. Stage runtime TypeScript server & packages (no node_modules junction, no history/data)
copyTreeFiltered(
  path.join(projectRoot, "apps", "local-server"),
  path.join(stagingRoot, "server", "apps", "local-server"),
  (_src, name) => name.endsWith(".ts") || name.endsWith(".js") || name.endsWith(".mjs") || name.endsWith(".cjs") || name.endsWith(".json"),
);
copyTreeFiltered(
  path.join(projectRoot, "packages"),
  path.join(stagingRoot, "server", "packages"),
  (_src, name) => name.endsWith(".ts") || name.endsWith(".sql") || name.endsWith(".json") || name.endsWith(".mjs") || name.endsWith(".cjs"),
);
// Include only the isolated, locked SDK tree. The normal source copy skips node_modules.
const dshDir = path.join("packages", "execution", "dsh-runtime");
const sdkModules = path.join(projectRoot, dshDir, "node_modules");
if (!fs.existsSync(path.join(sdkModules, "@deepseek-ai/dsh/lib/bin.js"))) {
  throw new Error("Missing DSH runtime. Run npm run dsh:install before packaging.");
}
fs.cpSync(sdkModules, path.join(stagingRoot, "server", dshDir, "node_modules"), {
  recursive: true,
  filter: src => ![".bin", ".cache"].includes(path.basename(src)) && !fs.lstatSync(src).isSymbolicLink(),
});
copyFileChecked(path.join(projectRoot, "packages/execution/dsh-restricted.yml"),
  path.join(stagingRoot, "server/packages/execution/dsh-restricted.yml"));
// Minimal package.json for ESM type: module in resources/server
const rootPkg = JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"));
fs.writeFileSync(
  path.join(stagingRoot, "server", "package.json"),
  JSON.stringify({ name: rootPkg.name, version: rootPkg.version, private: true, type: "module" }, null, 2),
  "utf8",
);

// 3. Stage web-dist
copyTreeFiltered(webDistRoot, path.join(stagingRoot, "web-dist"));

// 4. Generate resource-manifest.json with sha256 digests
const allResources = listFilesRecursive(stagingRoot);
const requiredPaths = [
  "runtime/node.exe",
  "server/apps/local-server/main.ts",
  "server/packages/memory/schema.sql",
  "server/packages/execution/dsh-restricted.yml",
  "server/packages/execution/dsh-runtime/node_modules/@deepseek-ai/dsh/lib/bin.js",
  "web-dist/index.html",
];
const requiredChecks = requiredPaths.map((rel) => {
  const found = allResources.find((item) => item.relativePath === rel);
  if (!found) {
    throw new Error(`Required resource missing from staging: ${rel}`);
  }
  return found;
});

const resourceManifest = {
  schemaVersion: "1.0.0",
  generatedAt: new Date().toISOString(),
  nodeVersion: "24.21.0",
  electronVersion: "45.5.0",
  electronBuilderVersion: "26.18.0",
  resolvedRoots: {
    toolsRoot,
    outputRoot,
    webDistRoot,
    nodeRuntimeRoot,
  },
  requiredChecks,
  files: allResources,
};
fs.writeFileSync(
  path.join(stagingRoot, "resource-manifest.json"),
  JSON.stringify(resourceManifest, null, 2),
  "utf8",
);

// 5. Invoke electron-builder from isolated PA_DESKTOP_TOOLS_ROOT (never modifying candidate/node_modules)
const builderModulePath = path.join(toolsRoot, "node_modules", "electron-builder");
if (!fs.existsSync(builderModulePath)) {
  throw new Error(`electron-builder not found in PA_DESKTOP_TOOLS_ROOT: ${builderModulePath}`);
}
const electronPkgPath = path.join(toolsRoot, "node_modules", "electron", "package.json");
const electronDistDir = path.join(toolsRoot, "node_modules", "electron", "dist");
if (!fs.existsSync(electronPkgPath) || !fs.existsSync(electronDistDir)) {
  throw new Error(`electron 45.5.0 dist not found in PA_DESKTOP_TOOLS_ROOT: ${electronDistDir}`);
}
const electronPkg = JSON.parse(fs.readFileSync(electronPkgPath, "utf8"));

const builder = require(builderModulePath);
const config = createBuildConfig({ outputRoot, stagingRoot });
config.electronDist = electronDistDir;
config.electronVersion = electronPkg.version;

// Create a minimal app staging dir so electron-builder never scans candidate/node_modules
const appDir = path.join(outputRoot, "_app");
fs.rmSync(appDir, { recursive: true, force: true });
fs.mkdirSync(path.join(appDir, "apps", "desktop"), { recursive: true });
fs.writeFileSync(
  path.join(appDir, "package.json"),
  JSON.stringify({
    name: rootPkg.name,
    version: rootPkg.version,
    private: true,
    main: "apps/desktop/main.cjs",
  }, null, 2),
  "utf8",
);
for (const file of ["main.cjs", "preload.cjs", "service-host.cjs", "state-store.cjs", "build-config.cjs"]) {
  copyFileChecked(path.join(projectRoot, "apps", "desktop", file), path.join(appDir, "apps", "desktop", file));
}
config.directories.app = appDir;

const builtArtifacts = await builder.build({
  targets: builder.Platform.WINDOWS.createTarget(["dir", "zip"], builder.Arch.x64),
  config,
  projectDir: appDir,
});

const unpackedExe = path.join(outputRoot, "win-unpacked", "Personal AI Organization.exe");
if (!fs.existsSync(unpackedExe)) {
  throw new Error(`Expected unpacked executable not found: ${unpackedExe}`);
}

const zipArtifact = builtArtifacts.find((p) => p.endsWith(".zip")) ?? null;
const summary = {
  ok: true,
  unpackedExe,
  unpackedExeSha256: sha256File(unpackedExe),
  zipArtifact,
  zipSha256: zipArtifact && fs.existsSync(zipArtifact) ? sha256File(zipArtifact) : null,
  resourceCount: allResources.length,
  requiredChecks,
  resolvedRoots: resourceManifest.resolvedRoots,
};

fs.writeFileSync(path.join(outputRoot, "package-manifest.json"), JSON.stringify(summary, null, 2), "utf8");
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
