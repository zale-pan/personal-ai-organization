"use strict";

const path = require("node:path");

// Electron derives the default userData directory from the product name.
function desktopIdentity(env = process.env) {
  if (env.PA_TRIAL_BUILD !== "1") {
    return { appId: "com.personal-ai-organization.desktop", productName: "Personal AI Organization" };
  }
  if (env.PA_DAILY_PREVIEW === "1") {
    return { appId: "com.personal-ai-organization.atelier.daily", productName: "Atelier Daily", packageName: "atelier-daily" };
  }
  return { appId: "com.personal-ai-organization.atelier.preview", productName: "Atelier Preview", packageName: "atelier-preview" };
}

function createBuildConfig({ outputRoot, stagingRoot, identity = desktopIdentity() }) {
  return {
    appId: identity.appId,
    productName: identity.productName,
    asar: true,
    directories: {
      output: path.resolve(outputRoot),
    },
    files: [
      "package.json",
      "apps/desktop/main.cjs",
      "apps/desktop/preload.cjs",
      "apps/desktop/icon.png",
      "apps/desktop/service-host.cjs",
      "apps/desktop/state-store.cjs",
      "apps/desktop/credentials-store.cjs",
      "apps/desktop/build-config.cjs",
    ],
    extraResources: [
      {
        from: path.join(stagingRoot, "runtime"),
        to: "runtime",
      },
      {
        from: path.join(stagingRoot, "server"),
        to: "server",
      },
      {
        from: path.join(stagingRoot, "web-dist"),
        to: "web-dist",
      },
      {
        from: path.join(stagingRoot, "resource-manifest.json"),
        to: "resource-manifest.json",
      },
    ],
    win: {
      target: [
        { target: "dir", arch: ["x64"] },
        { target: "zip", arch: ["x64"] },
      ],
      executableName: identity.productName,
      ...(identity.packageName === "atelier-daily"
        ? { icon: path.join(__dirname, "icon.png"), signExecutable: false }
        : { signAndEditExecutable: false }),
    },
    npmRebuild: false,
    buildDependenciesFromSource: false,
  };
}

module.exports = {
  createBuildConfig,
  desktopIdentity,
};
