type Criterion = { id: string; assertion: string };
type Command = { argv: string[]; cwd?: string | null };

// A display label only. Preserve argument boundaries, including whitespace and quotes.
function argument(value: string) {
  return /^[\p{L}\p{N}_./:@+=-]+$/u.test(value) ? value : JSON.stringify(value);
}

export function commandLabel({ argv, cwd }: Command) {
  const directory = !cwd || cwd === "." ? "项目根目录" : "目录 " + argument(cwd);
  return argv.map(argument).join(" ") + " · " + directory;
}

const reviewPrefix = "[独立审查] ";
export function readCriterion({ id, assertion }: Criterion) {
  if (assertion.startsWith(reviewPrefix)) {
    const text = assertion.slice(reviewPrefix.length).trim();
    return { id, text, kind: text ? "review" as const : "invalid" as const };
  }
  if (assertion.trim().startsWith("{")) {
    try {
      const spec = JSON.parse(assertion);
      if (spec && typeof spec === "object" && "argv" in spec) {
        if (!Object.keys(spec).every(key => ["id", "argv", "cwd"].includes(key)) ||
            ("id" in spec && (typeof spec.id !== "string" || !spec.id.trim())) ||
            (spec.cwd != null && (typeof spec.cwd !== "string" || !spec.cwd.trim() || spec.cwd.includes("\0"))) ||
            !Array.isArray(spec.argv) || !spec.argv.length ||
            spec.argv.some((arg: unknown) => typeof arg !== "string" || !arg || arg.includes("\0"))) {
          return { id, text: assertion, kind: "invalid" as const };
        }
        return { id, text: commandLabel(spec), kind: "command" as const };
      }
    } catch { /* Free text and older assertions can contain object literals. */ }
  }
  return { id, text: assertion, kind: "legacy" as const };
}

export function groupCriteria(entries: Criterion[]) {
  const items = entries.map(readCriterion);
  return {
    manual: items.filter(item => item.kind !== "command"),
    commands: items.filter(item => item.kind === "command"),
  };
}
