"use client";

import type { CommentThread } from "@camera-path/types/api";
import type { ReactNode } from "react";

export function CommentHistory({
  thread,
  editFirstNote,
  compact,
}: {
  thread: CommentThread;
  editFirstNote?: (text: string) => ReactNode;
  compact?: boolean;
}) {
  // A replay can confirm the current status before history contains a new reply.
  const lastMessage = thread.messages.at(-1);
  const statusText =
    thread.pin.status === "done" || !lastMessage
      ? null
      : thread.pin.status === "in_progress"
        ? "An agent is working on this."
        : lastMessage.is_solution
          ? null
          : "Waiting for an agent.";

  return (
    <div
      aria-label="Comment history"
      aria-live="polite"
      className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto"
    >
      <ol className="shrink-0 space-y-3 p-3">
        {thread.messages.map(
          ({ id, text, is_solution, annotation, author_kind }) => (
            <li
              key={id}
              className={`min-w-0 rounded-lg px-3 py-2 ${author_kind === "local_agent" ? "mr-3 bg-muted/50" : "ml-3 bg-ring/10"}`}
            >
              {author_kind === "local_agent" && (
                <p className="text-xs font-medium text-muted-foreground">
                  Agent
                </p>
              )}
              {is_solution && (
                <p className="text-xs font-medium text-muted-foreground">
                  Solution
                </p>
              )}
              {id === thread.pin.id && editFirstNote ? (
                editFirstNote(text)
              ) : (
                <p className="whitespace-pre-wrap wrap-anywhere text-sm">
                  {text}
                </p>
              )}
              {annotation && (
                // eslint-disable-next-line @next/next/no-img-element -- same-origin cookie is required; don't proxy through the image optimizer.
                <img
                  src={annotation.thumbnail_url}
                  alt="Scene annotation"
                  className={`mt-2 max-w-full rounded object-contain ${compact ? "max-h-[min(7rem,12dvh)]" : "max-h-48"}`}
                />
              )}
            </li>
          ),
        )}
        {statusText && (
          <li className="rounded-lg border border-dashed px-3 py-2 text-sm text-muted-foreground">
            {statusText}
          </li>
        )}
      </ol>
    </div>
  );
}
