"use client";

import type { CommentThread } from "@camera-path/types/api";

export function DesktopCommentHistory({ thread }: { thread: CommentThread }) {
  return (
    <div
      aria-label="Comment history"
      aria-live="polite"
      className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto"
    >
      <ol className="shrink-0 space-y-3 p-3">
        {thread.messages.map(({ id, text }) => (
          <li key={id} className="rounded-lg bg-muted/50 px-3 py-2">
            <p className="whitespace-pre-wrap wrap-anywhere text-sm">{text}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}
