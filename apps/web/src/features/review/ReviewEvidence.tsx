import type { ReviewComment, ReviewFollowUpComment, ReviewSnapshot } from "../../../../../packages/contracts/review.ts";
import { CheckIcon, CloseIcon, ShieldIcon } from "../../components/Icons.tsx";
import { commandLabel, groupCriteria, readCriterion } from "../../components/reviewCriteria.ts";
import { roleToneClass } from "../../role-tone.ts";
import { reviewSource, type ReviewContext } from "./ReviewConversation.tsx";

type Criterion = ReviewSnapshot["acceptance"][number];

export function criterionLabel(criterion: Criterion) {
  const { kind, text } = readCriterion(criterion);
  return kind === "command" ? "自动化检查 · " + text : text;
}

function reviewCriteria({ acceptance, checks }: ReviewSnapshot) {
  const { manual, commands } = groupCriteria(acceptance);
  const results = new Map(checks.map(check => [check.id, commandLabel(check)]));
  return { manual, outstanding: commands.filter(command => results.get(command.id) !== command.text) };
}

export function evidenceLimit(review: ReviewSnapshot, missing = reviewCriteria(review).outstanding): string {
  if (review.kind === "direct") return "快速修改未经独立验收，请自行检查效果。";
  if (!review.checks.length) return "未运行自动化检查，也没有界面实测记录。";
  if (review.checks.some(check => check.exitCode !== 0)) return "有自动化检查未通过。";
  if (missing.length > 0) return `有 ${missing.length} 项自动化检查没有执行记录，请核对。`;
  return "自动化检查已通过，界面效果请另行确认。";
}

function CheckResult({ check }: { check: ReviewSnapshot["checks"][number] }) {
  const ok = check.exitCode === 0;
  return (
    <details className="rv-check">
      <summary>
        <span className={ok ? "rv-positive" : "rv-negative"}>
          {ok ? <CheckIcon /> : <CloseIcon />} {ok ? "通过" : "未通过"}
        </span>{" "}
        <code>{commandLabel(check)}</code>
      </summary>
      <div>退出码 <code>{check.exitCode}</code></div>
      <time dateTime={check.completedAt}>{new Date(check.completedAt).toLocaleString("zh-CN")}</time>
    </details>
  );
}

export function PreviousComment({ note, draft = false }: { note: ReviewFollowUpComment; draft?: boolean }) {
  return (
    <div className="rv-past-comment">
      {draft && <code>{note.path} · </code>}
      <code>{draft ? (note.side === "old" ? "原文" : "旧副本") : (note.side === "old" ? "上轮原文件" : "上轮新文件")}第 {note.line}{note.endLine && note.endLine !== note.line ? "–" + note.endLine : ""} 行</code>
      <p>{note.text}</p>
      {note.acceptanceId && <div className="rv-muted">{draft ? "验收条件" : "上轮验收"} · {note.acceptanceId}
        {note.assertion && " · " + criterionLabel({ id: note.acceptanceId, assertion: note.assertion })}
      </div>}
    </div>
  );
}

interface FollowUpProps {
  review: ReviewSnapshot;
  onInspect: (note: ReviewFollowUpComment) => void;
  onCompare?: (note: ReviewFollowUpComment) => void;
}

function FollowUp({ review, onInspect, onCompare }: FollowUpProps) {
  const source = review.followUp;
  if (!source?.comments.length) return null;
  const paths = new Set(review.files.map(file => file.path));
  return (
    <section aria-label="上轮批注">
      <h3>上轮批注 · {source.comments.length}</h3>
      <details className="rv-origin">
        <summary>{source.kind === "round" ? "按方案实施" : "快速修改"} · 来源详情</summary>
        <div>源候选 <code>{source.candidateId}</code></div>
        <div>版本 <code>{source.digest}</code></div>
        <div>批次 <code>{source.requestId}</code></div>
        <time dateTime={source.createdAt}>{new Date(source.createdAt).toLocaleString("zh-CN")}</time>
      </details>
      <p className="rv-muted">行号来自上一版，请对照本轮文件逐条复核。</p>
      {source.comments.map((note, index) => (
        <div key={index} className="rv-follow-up">
          <strong>{index + 1}. <code>{note.path}</code></strong>
          <PreviousComment note={note} />
          {paths.has(note.path)
            ? <div className="rv-follow-up-actions">
              {onCompare && !source.recoveryToken && <button type="button" className="btn btn-line" onClick={() => onCompare(note)}
                aria-label={"对比返修前后 · 批注 " + (index + 1) + " · " + note.path}>对比返修前后</button>}
              <button type="button" className="btn btn-ghost" onClick={() => onInspect(note)}
                aria-label={"查看本轮差异 · 批注 " + (index + 1) + " · " + note.path}>查看本轮差异</button>
            </div>
            : <span className="rv-unmatched">本轮差异未包含此文件</span>}
        </div>
      ))}
    </section>
  );
}

export function ReviewEvidence({ review, context, projectId, notes, onLocate, onRevise, onInspect, onCompare }: FollowUpProps & {
  context?: ReviewContext;
  projectId: string;
  notes: ReviewComment[];
  onLocate: (note: ReviewComment) => void;
  onRevise?: (draft: ReviewSnapshot["feedback"][number]["draft"]) => void;
}) {
  const { checks, reviewVerdict, feedback } = review;
  const { direct, round } = reviewSource(context, projectId, review);
  const roles = context?.roles ?? [];
  // Keep historical credits intact, even when a role was renamed or removed.
  const credit = (name: string, id?: string) => id && roles.some(member => member.id === id)
    ? <span className={`role-identity ${roleToneClass(id, roles)}`}>{name}</span> : name;
  const verdictLabel = reviewVerdict === "approved" ? "独立审查通过"
    : reviewVerdict === "rejected" ? "独立审查未通过"
    : reviewVerdict === "ambiguous" ? "独立审查结论不明确" : "暂无独立审查结论";
  const { manual, outstanding } = reviewCriteria(review);
  const reference = (note: ReviewComment) => <button type="button" className="rv-reference"
    title={note.text} onClick={() => onLocate(note)}>
    <code>{note.path}</code>
    <span>↵ {note.side === "old" ? "原文件" : "新文件"} · {note.line}{note.endLine && "–" + note.endLine}</span>
  </button>;
  return (
    <>
      {notes.length > 0 && <section aria-label="待提交批注">
        <h3>待提交批注 · {notes.length}</h3>
        {notes.map((note, index) => review.conflicts.length
          ? <PreviousComment key={index} note={note} draft />
          : <div key={index}>{reference(note)}</div>)}
      </section>}
      <section>
        <h3><ShieldIcon /> 验收记录</h3>
        {(review.implementationName || review.reviewerName) && <div className="rv-members">
          {review.implementationName && <span>实施 · {credit(review.implementationName, direct?.roleId ?? round?.manifest?.implementationRoleId)}</span>}
          {review.reviewerName && <span>审核 · {credit(review.reviewerName, round?.manifest?.reviewRoleId)}</span>}
        </div>}
        {review.kind === "round" && (
          <strong className={reviewVerdict === "approved" ? "rv-positive" : reviewVerdict === "rejected" ? "rv-negative" : ""}>
            {reviewVerdict === "approved" && <CheckIcon />} {verdictLabel}
          </strong>
        )}
        {review.kind === "round" && <p className="rv-muted">{evidenceLimit(review, outstanding)}</p>}
      </section>
      {manual.length > 0 && (
        <section>
          <h3>验收条件 · {manual.length}</h3>
          {manual.map(entry => <div className="rv-criterion" key={entry.id}>
            <code>{entry.id}</code><div>{entry.text}</div>
          </div>)}
        </section>
      )}
      {(checks.length > 0 || outstanding.length > 0) && <section>
        <h3>自动化检查 · {checks.length + outstanding.length}</h3>
        {checks.map(check => <CheckResult key={check.id} check={check} />)}
        {outstanding.map(command => <div key={command.id}>无执行记录 · <code>{command.text}</code></div>)}
      </section>}
      <FollowUp review={review} onInspect={onInspect} onCompare={onCompare} />
      {feedback.length > 0 && <section>
        <h3>返修记录 · {feedback.length}</h3>
        {feedback.map(item => (
          <details key={item.requestId} open={review.supersededByPlanId && feedback.length === 1 ? true : undefined}>
            <summary>{item.draft.reviewSource?.recoveryToken
              ? "按最新版重做" + (item.comments.length ? " · " + item.comments.length + " 条批注" : "")
              : item.comments.length + " 条批注 · " + (item.digest === review.digest ? "当前版本" : "之前版本")}</summary>
            {item.digest !== review.digest && <code>{item.digest}</code>}
            <time className="rv-muted" dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString("zh-CN")}</time>
            {item.comments.map((comment, index) =>
              <div key={index} className="rv-past-comment">
                {!review.conflicts.length && !item.draft.reviewSource?.recoveryToken && item.digest === review.digest && review.digest && review.files.some(file => file.path === comment.path)
                  ? reference(comment)
                  : <code>{comment.path} · {comment.side === "old" ? "原" : "新"} {comment.line}{comment.endLine && comment.endLine !== comment.line ? "–" + comment.endLine : ""}</code>}
                {comment.acceptanceId && <code> · {comment.acceptanceId}</code>}
                <p>{comment.text}</p>
              </div>)}
            {onRevise && !item.draft.reviewSource?.recoveryToken && item.digest === review.digest &&
              <button className="btn btn-line" type="button" onClick={() => onRevise(item.draft)}>打开返修草稿</button>}
          </details>
        ))}
      </section>}
      <section>
        <details className="rv-origin">
          <summary>项目与版本详情</summary>
          <div>目标项目 <code>{review.targetRoot}</code></div>
          {review.digest && <div>版本 <code>{review.digest}</code></div>}
          <p className="rv-muted">采纳仅更新本地文件，不会提交或推送 Git。</p>
        </details>
      </section>
    </>
  );
}
