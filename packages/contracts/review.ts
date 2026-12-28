export type ReviewKind = "round" | "direct";

/** Multiple @mentions must share a discussion path. Individual previews can
 * still be available when a pair cannot be dispatched together. */
export function discussionGroupIssue(backends: readonly string[]): string | null {
  const api = backends.some(id => id === "openai-api" || id === "deepseek-api");
  const local = backends.some(id => id === "codex-app-server" || id === "deepseek-harness" || id === "agy");
  return api && local ? "模型 API 成员和本地成员需要分开发送。请先移除一位成员，再分别提及。" : null;
}

export interface ReviewSource {
  kind: ReviewKind;
  id: string;
  digest: string;
  requestId: string;
  /** A new proposal against the current project, never an approval to overwrite it. */
  recoveryToken?: string;
}

export interface ReviewComment {
  path: string;
  side: "old" | "new";
  line: number;
  endLine?: number;
  text: string;
  acceptanceId?: string;
}

export interface ReviewDraft {
  reviewSource: ReviewSource;
  sourceMessageId?: string;
  taskId?: string;
  title: string;
  body: string;
  paths: Array<{ path: string; operation: "add" | "modify" | "delete" }>;
  references: string[];
  acceptance: string[];
  visibility: string[];
}

export interface ReviewFeedback {
  digest: string;
  requestId: string;
  createdAt: string;
  comments: Array<ReviewComment & { contextHash: string }>;
  draft: ReviewDraft;
}

export type ReviewFollowUpComment = ReviewComment & { assertion?: string };

/** Immutable notes from the exact batch that led to this plan, never anchors on its new files. */
export interface ReviewFollowUp extends ReviewSource {
  candidateId: string;
  createdAt: string;
  comments: ReviewFollowUpComment[];
}

export interface ReviewFile {
  path: string;
  status: "added" | "modified" | "deleted";
  binary: boolean;
  truncated: boolean;
  diff: string;
  unavailableReason?: string;
}

export interface ReviewFileResponse {
  id: string;
  kind: ReviewKind;
  candidateId: string;
  digest: string;
  /** Read-only comparison of the current project (-) with the old candidate (+). */
  recoveryToken?: string;
  file: ReviewFile;
}

export interface ReviewRevisionResponse extends ReviewFileResponse {
  previous: ReviewSource & { candidateId: string };
  unchanged: boolean;
}

export interface ReviewDiffLine {
  kind: "header" | "hunk" | "context" | "add" | "delete" | "notice";
  text: string;
  oldLine?: number;
  newLine?: number;
}

// Keep UI anchors and server validation identical. A deleted line can itself
// start with "---", so only interpret headers before the first hunk.
export function parseReviewDiff(diff: string): ReviewDiffLine[] {
  if (!diff) return [];
  let before = 0, after = 0, inHunk = false;
  return diff.split("\n").map((text): ReviewDiffLine => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      inHunk = true;
      return { kind: "hunk", text };
    }
    if (!inHunk && /^(---|\+\+\+) /.test(text)) return { kind: "header", text };
    if (inHunk && text.startsWith("-")) return { kind: "delete", text, oldLine: before++ };
    if (inHunk && text.startsWith("+")) return { kind: "add", text, newLine: after++ };
    if (inHunk && text.startsWith(" ")) return { kind: "context", text, oldLine: before++, newLine: after++ };
    return { kind: "notice", text };
  });
}

export interface ReviewSnapshot {
  kind: ReviewKind;
  id: string;
  fullFileAvailable?: boolean;
  sourceMessageId?: string;
  conversationId?: string;
  candidateId: string;
  digest: string;
  targetRoot: string;
  state: string;
  title: string;
  files: ReviewFile[];
  planVersion?: number;
  supersededByPlanId?: string;
  followUp?: ReviewFollowUp;
  closed?: boolean;
  implementationName?: string;
  reviewerName?: string;
  revision?: number;
  manifestHash?: string;
  acceptance: Array<{ id: string; assertion: string }>;
  checks: Array<{ id: string; argv: string[]; cwd: string; exitCode: number; completedAt: string }>;
  reviewVerdict?: "approved" | "rejected" | "ambiguous" | null;
  conflicts: string[];
  recovery?: { token: string; paths: string[] };
  canApply: boolean;
  canFeedback: boolean;
  feedback: ReviewFeedback[];
  applyHistory: { status: "available" | "partial" | "reverted"; paths: string[] } | null;
}

export type ExecutionPhase = "discussion" | "plan_review" | "implementation" | "verification" | "direct";
export interface ExecutionPreview {
  roleId: string;
  phase: ExecutionPhase;
  configVersion: number;
  backend: string;
  available: boolean;
  reason: string | null;
  access: "read" | "candidate" | "patch" | "none";
  model: string | null;
  /** A successful account probe found a conflicting model or effort. */
  modelMismatch?: boolean;
}
