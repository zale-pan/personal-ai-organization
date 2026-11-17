import { setTimeout as delay } from "node:timers/promises";

const args = process.argv.slice(2);
function value(name: string): string {
  const index = args.indexOf(name);
  return index >= 0 ? (args[index + 1] ?? "") : "";
}

const projectId = value("--project-id");
const taskId = value("--task-id");
const roundId = value("--round-id");
const mode = process.env.PA_DIAGNOSTIC_MODE ?? "success";
if (!projectId || !taskId || !roundId) {
  process.stderr.write("diagnostic identity arguments are required\n");
  process.exit(2);
}

process.stdout.write(`${JSON.stringify({ step: "identity", projectId, taskId, roundId })}\n`);
await delay(20);
process.stdout.write(`${JSON.stringify({ step: "workspace", ok: true })}\n`);
if (mode === "fail") {
  process.stderr.write("controlled diagnostic failure\n");
  process.exit(3);
}
if (mode === "slow") {
  await delay(60_000);
}
if (mode === "large") {
  const chunk = "汉".repeat(10_000);
  for (let index = 0; index < 60; index += 1) {
    process.stdout.write(chunk);
  }
}
await delay(20);
process.stdout.write(`${JSON.stringify({ step: "complete", ok: true })}\n`);
