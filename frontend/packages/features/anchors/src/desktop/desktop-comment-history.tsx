"use client";

import type {
  CommentFixRequestStatus,
  CommentThread,
} from "@camera-path/types/api";

const fixLabels = {
  queued: "Fix queued",
  claimed: "Fix in progress",
  succeeded: "Fix completed",
  failed: "Fix failed",
} satisfies Record<CommentFixRequestStatus, string>;

export function DesktopCommentHistory({ thread }: { thread: CommentThread }) {
  const requestByMessage = new Map(
    thread.requests.map((request) => [request.message_id, request]),
  );
  return (
    <div
      aria-label="Comment history"
      aria-live="polite"
      className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto"
    >
      <ol className="shrink-0 space-y-3 p-3">
        {thread.messages.map((message) => {
          const request = requestByMessage.get(message.id);
          return (
            <li key={message.id} className="rounded-lg bg-muted/50 px-3 py-2">
              {message.kind !== "comment" && (
                <p className="mb-1 text-xs font-medium text-muted-foreground">
                  {message.kind === "progress"
                    ? "Agent progress"
                    : "Agent result"}
                </p>
              )}
              <p className="whitespace-pre-wrap wrap-anywhere text-sm">
                {message.text}
              </p>
              {request && (
                <p className="mt-1 text-xs font-medium text-muted-foreground">
                  {fixLabels[request.status]}
                </p>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}
