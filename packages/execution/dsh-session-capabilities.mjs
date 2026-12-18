import fs from "node:fs";
import { join } from "node:path";

export const name = "dsh-session-capabilities";
export const inject = ["tools", "sandboxPolicy"];

const PROBED_TOOLS = [
  "write",
  "edit",
  "apply_patch",
  "bash",
  "pwsh",
  "run_code",
  "spawn_agent",
];

export function apply(ctx) {
  ctx.on("agent/created", ({ agent }) => {
    const registry = ctx.tools;
    const names = registry.schemas(agent).map((x) => x.name);
    const calls = Object.fromEntries(
      PROBED_TOOLS.map((key) => [
        key,
        // rc.5 scopes step admission to the visible definitions. Reject even a
        // conditional registration, as well as any directly executable definition.
        [Boolean(registry.get(key, agent)), Boolean(registry.executable(key, agent))],
      ]),
    );
    const policy = ctx.sandboxPolicy.resolve({ session: agent.session });
    const outPath =
      process.env.PA_DSH_CAPABILITY_WITNESS_PATH ||
      join(process.env.DSH_HOME || process.cwd(), "session-capabilities.json");
    fs.writeFileSync(outPath, JSON.stringify({ names, calls, policy }), "utf8");
  });
}
