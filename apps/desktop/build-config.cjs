"use strict";

const path = require("node:path");

function createBuildConfig({ outputRoot, stagingRoot }) {
  const trial = process.env.PA_TRIAL_BUILD === "1";
  return {
    appId: trial ? "com.personal-ai-organization.atelier.preview" : "com.personal-ai-organization.desktop",
    productName: trial ? "Atelier Preview" : "Personal AI Organization",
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
      executableName: trial ? "Atelier Preview" : "Personal AI Organization",
      signAndEditExecutable: false,
    },
    npmRebuild: false,
    buildDependenciesFromSource: false,
  };
}

module.exports = {
  createBuildConfig,
};
