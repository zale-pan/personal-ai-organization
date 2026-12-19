// Lexical convenience only. The server must still validate the submitted
// relative path and check actual filesystem boundaries, aliases and links.
const outside = "该路径不在当前项目内，请选择项目内的文件。";
const unsafe = "请检查文件路径，不能包含上级目录、空目录名或特殊路径。";

export function projectFile(root: string, input: string): { path: string; error?: string } {
  const raw = input.trim();
  if (!raw) return { path: "" };
  const quoted = raw.startsWith('"') || raw.startsWith("'");
  const path = (quoted && raw.length > 1 && raw.at(-1) === raw[0] ? raw.slice(1,-1) : raw).replaceAll("\\","/");
  if (!path || /[\x00-\x1f"]/.test(path) || (quoted && raw.at(-1) !== raw[0])) return { path: input, error: unsafe };
  if (path.startsWith("//")) return { path: input, error:"请使用本机项目中的文件，不支持网络共享或设备路径。" };
  const windows = /^[A-Za-z]:\//.test(path);
  const absolute = windows || path.startsWith("/");
  const value = absolute ? path : path.replace(/^\.\//,"");
  const parts = value.split("/");
  if (parts.slice(absolute ? 1 : 0).some(part =>
    !part || part === "." || part === ".." || part.includes(":") || (windows && /[. ]$/.test(part)))) {
    return { path:input, error:unsafe };
  }
  if (!absolute) return { path:value };
  const base = root.replaceAll("\\","/").replace(/\/+$/,"");
  if (!root || base.startsWith("//") || (windows ? !/^[A-Za-z]:(\/|$)/.test(base) : !root.startsWith("/"))) {
    return { path:input, error:outside };
  }
  const parent = base.split("/");
  const key = (part: string) => windows ? part.toLowerCase() : part;
  if (parts.length <= parent.length || parent.some((part,i) => key(part) !== key(parts[i]))) return { path:input,error:outside };
  const relative = parts.slice(parent.length).join("/");
  if (relative !== relative.trim()) return { path:input, error:unsafe };
  return { path:relative };
}

export function projectFiles(root: string, value: string) {
  const rows = value.split(/\r?\n/).map(line => projectFile(root, line));
  const errorAt = rows.findIndex(row => !!row.error);
  const error = errorAt < 0 ? "" : (rows.length > 1 ? "第 " + (errorAt+1) + " 行" : "") + rows[errorAt].error;
  return { paths: rows.map(row => row.path).filter(Boolean), error, text: rows.map(row => row.path).join("\n") };
}

// A paste may be converted immediately. For single keystrokes wait until
// blur, so typing through the project prefix never changes the cursor.
export function pastedPaths(root: string, text: string, event: Event) {
  const input = event as InputEvent;
  if (input.isComposing || (input.inputType !== "insertFromPaste" && (input.data?.length ?? 0) < 2)) return text;
  const result = projectFiles(root, text);
  return result.error ? text : result.text;
}
