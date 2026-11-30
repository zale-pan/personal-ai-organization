"use strict";
const crypto = require("node:crypto");
const fs = require("node:fs");
const Module = require("node:module");

const nativeNodePath = process.env.PA_DSH_KOFFI_NATIVE_PATH;
const expectedVersion = process.env.PA_DSH_KOFFI_VERSION;
const expectedSha256 = (process.env.PA_DSH_KOFFI_SHA256 || "").trim().toLowerCase();

function verifyNativeBinarySha256(filePath) {
  if (!expectedSha256) {
    throw new Error("Missing expected native Koffi SHA-256 (PA_DSH_KOFFI_SHA256)");
  }
  const bytes = fs.readFileSync(filePath);
  const actual = crypto.createHash("sha256").update(bytes).digest("hex").toLowerCase();
  if (actual !== expectedSha256) {
    throw new Error(
      `Native Koffi SHA-256 mismatch for ${filePath}: expected ${expectedSha256}, got ${actual}`,
    );
  }
}

if (nativeNodePath && fs.existsSync(nativeNodePath)) {
  const platformTag = `@koromix/koffi-${process.platform}-${process.arch}`;
  const platformTagWin = `@koromix\\koffi-${process.platform}-${process.arch}`;
  const matchesKoffiNativeTarget = (target) =>
    typeof target === "string" &&
    (target.endsWith(platformTag) || target.endsWith(platformTagWin));

  const origExistsSync = fs.existsSync;
  fs.existsSync = function patchedExistsSync(p) {
    if (matchesKoffiNativeTarget(p)) {
      return true;
    }
    return origExistsSync.call(fs, p);
  };

  const origResolveFilename = Module._resolveFilename;
  Module._resolveFilename = function patchedResolveFilename(request, parent, isMain, options) {
    if (matchesKoffiNativeTarget(request)) {
      return nativeNodePath;
    }
    return origResolveFilename.call(Module, request, parent, isMain, options);
  };

  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === nativeNodePath || matchesKoffiNativeTarget(request)) {
      verifyNativeBinarySha256(nativeNodePath);
      const nativeMod = origLoad.call(Module, nativeNodePath, parent, isMain);
      if (expectedVersion && nativeMod && nativeMod.version && nativeMod.version !== expectedVersion) {
        throw new Error(
          `Mismatched native Koffi module version: expected ${expectedVersion}, got ${nativeMod.version}`,
        );
      }
      return nativeMod;
    }
    return origLoad.call(Module, request, parent, isMain);
  };
}
