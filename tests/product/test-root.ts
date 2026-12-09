import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

function isSameOrInside(candidate: string, parent: string): boolean {
  const rel = relative(parent, candidate);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel))
  );
}

export function resolveTestRoot(): string {
  const configured = process.env.PA_TEST_ROOT?.trim();
  const root = configured ? resolve(configured) : join(tmpdir(), "pao-tests");
  if (configured && isSameOrInside(root, resolve(process.cwd()))) {
    throw new Error("refusing to use project root or a path inside it as PA_TEST_ROOT");
  }
  mkdirSync(root, { recursive: true });
  return realpathSync.native(root);
}

export function createTempTestDir(prefix: string): string {
  return mkdtempSync(join(resolveTestRoot(), prefix));
}
