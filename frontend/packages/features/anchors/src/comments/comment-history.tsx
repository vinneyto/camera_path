"use client";

import { useAuth } from "@camera-path/api/identity/auth-provider";
import type { CommentThread } from "@camera-path/types/api";
import type { ReactNode } from "react";
import { CommentFileOriginal } from "./comment-file-original";
import { CommentImageLightbox } from "./comment-image-lightbox";

export function CommentHistory({
  thread,
  editFirstNote,
  compact,
  sceneEntry,
}: {
  thread: CommentThread;
  editFirstNote?: (text: string) => ReactNode;
  compact?: boolean;
  sceneEntry?: (messageId: string) => ReactNode;
}) {
  const { userId } = useAuth();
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
          ({
            id,
            text,
            is_solution,
            annotation,
            // Vercel can roll out before the API starts sending attachments.
            attachments: [screenshot] = annotation ? [annotation] : [],
            file_attachments = [],
            author_kind,
            author_id,
          }) => (
            <li
              key={id}
              className={`min-w-0 rounded-lg px-3 py-2 ${author_kind !== "local_agent" && userId != null && author_id === userId ? "ml-3 bg-ring/10" : "mr-3 bg-muted/50"}`}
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
              {screenshot &&
                (!("kind" in screenshot) ||
                  screenshot.kind === "screenshot") && (
                  <CommentImageLightbox
                    thumbnailSrc={screenshot.thumbnail_url}
                    originalSrc={screenshot.image_url}
                    alt="Scene annotation"
                    openLabel="Open scene annotation"
                    thumbnailClassName={
                      compact ? "max-h-[min(7rem,12dvh)]" : "max-h-48"
                    }
                  />
                )}
              {file_attachments.length > 0 && (
                <ul aria-label="Attached files" className="mt-2 space-y-1">
                  {file_attachments.map((file) => (
                    <CommentFileOriginal
                      key={file.library_asset_id}
                      file={file}
                    />
                  ))}
                </ul>
              )}
              {sceneEntry?.(id)}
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
