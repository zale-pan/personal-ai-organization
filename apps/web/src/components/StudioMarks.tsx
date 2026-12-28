// A folded sheet makes the A, with the same registration square as the wordmark.
export function FoldedSheet() {
  return (
    <svg className="studio-fold" width="118" height="78" viewBox="0 0 118 78"
      aria-hidden="true" fill="none" strokeLinejoin="round" strokeLinecap="round">
      <g stroke="currentColor" strokeWidth=".85" opacity=".42">
        <path d="M10 60h94M33 68h40M18 28h7m-3.5-3.5v7" />
      </g>
      <path d="M19 60 49 10l23 3-30 50Z" fill="#ba4836" />
      <path d="m20 60 28-47 10 4-24 42Z" fill="#e96d52" />
      <path d="m32 62 20-39 20-10-30 50Z" fill="#8b3527" />
      <path d="m49 10 23 3 16 45-21 5Z" fill="#f99479" />
      <path d="m49 10 18 53 5-50Z" fill="#ffd2ae" />
      <path d="m72 13 16 45-21 5Z" fill="#eb6e54" />
      <g stroke="#a43829" strokeWidth=".92">
        <path d="m70 60 14-5m-14 2 13-4.5m-13 1.5 12-4m-12 1 11-3.8m-11 .8 10-3.4m-10 .4 9-3" />
      </g>
      <path d="m40 47 30-10 4 10-33 7Z" fill="#fbebcc" stroke="#c07453" strokeWidth=".6"/>
      <path d="m41 54 6 4 27-11Z" fill="#c8513f"/>
      <path d="M89 11c.8 6 2 7.2 7 8-5 .9-6.2 2-7 8-.8-6-2-7.1-7-8 5-.8 6.2-2 7-8Z" fill="var(--seal-text)"/>
      <rect x="77" y="7" width="4" height="4" rx=".7" fill="#dd674f" />
    </svg>
  );
}

// Keep the member's colour and the job's silhouette independent.
export function MemberMark({ kind }: { kind?: string }) {
  return (
    <svg className="member-mark" width="22" height="22" viewBox="0 0 22 22"
      aria-hidden="true" fill="none" stroke="currentColor" strokeLinecap="round"
      strokeLinejoin="round" strokeWidth="1.4">
      <rect width="22" height="22" rx="7" fill="currentColor" fillOpacity=".12" stroke="none" />
      {kind === "implementation" ? (
        <path d="M11 4.6 17 8v6l-6 3.4L5 14V8ZM5 8l6 3.4L17 8m-6 3.4v6" />
      ) : kind === "review" ? (
        <path d="M11 4.5 16.5 7v4c0 3-2.8 5.4-5.5 6.8C8.3 16.4 5.5 14 5.5 11V7ZM8.6 11l1.7 1.8 3.5-3.6" />
      ) : (
        <path d="m11 4.5 6.5 4-6.5 4-6.5-4Zm-6.5 9 6.5 4 6.5-4M4.5 11l6.5 4 6.5-4" />
      )}
    </svg>
  );
}
