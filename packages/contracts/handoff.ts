// The transfer picker lists conversation text only. Generated requests and
// raw file payloads are for their own plan/review surfaces.
export function isFileSubmission(body: string) {
  if (body.trimStart().startsWith("{")) {
    try {
      const files: unknown = JSON.parse(body)?.files;
      return Array.isArray(files) && files.length > 0 &&
        files.every(f => typeof f?.path === "string" && typeof f.content === "string");
    } catch { /* Ordinary chat text. */ }
  }
  return false;
}

export function isHandoffText(author: string, body: string) {
  return author.trim().toLowerCase() !== "system" && !!body.trim() &&
    !body.startsWith("[方案评审] ") && !isFileSubmission(body);
}
