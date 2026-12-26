"use client";

import { useAuth } from "@camera-path/api/identity/auth-provider";
import type {
  CommentThread,
  PublicCommentThread,
} from "@camera-path/types/api";
import { Check, CircleAlert, LoaderCircle } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { CommentImageLightbox } from "./comment-image-lightbox";
import { CommentFileOriginal } from "./comment-file-original";

export function CommentHistory({
  thread,
  editFirstNote,
  compact,
  publicProjectId,
  renderProposal,
}: {
  thread: CommentThread | PublicCommentThread;
  editFirstNote?: (text: string) => ReactNode;
  compact?: boolean;
  publicProjectId?: string;
  renderProposal?: (versionId: string, messageId: string) => ReactNode;
}) {
  const { userId } = useAuth();
  // A replay can confirm the current status before history contains a new reply.
  const lastMessage = thread.messages.at(-1);
  const statusText =
    thread.pin.status === "done" || !lastMessage
      ? null
      : thread.pin.status === "in_progress"
        ? "An agent is working on this."
        : lastMessage.is_solution ||
            (publicProjectId === undefined &&
              (lastMessage.author_kind === "local_agent" ||
                thread.messages.some(
                  (message) =>
                    "tool_activity" in message && message.tool_activity,
                )))
          ? null
          : "Waiting for an agent.";

  return (
    <div
      aria-label="Comment history"
      aria-live="polite"
      className="flex min-h-0 flex-1 flex-col-reverse overflow-y-auto"
    >
      <ol className="shrink-0 space-y-3 p-3">
        {thread.messages.map((message) => {
          const annotation =
            "annotation" in message ? message.annotation : undefined;
          const author_id = "author_id" in message ? message.author_id : null;
          const {
            id,
            text,
            is_solution,
            // Vercel can roll out before the API starts sending attachments.
            attachments: [screenshot] = annotation ? [annotation] : [],
            file_attachments = [],
            linked_project,
            author_kind,
          } = message;
          const mediaPath =
            publicProjectId === undefined
              ? undefined
              : `/api/v1/projects/${encodeURIComponent(publicProjectId)}/comment-pins/${encodeURIComponent(thread.pin.id)}/public-thread/messages/${encodeURIComponent(id)}`;
          const activity =
            mediaPath === undefined && "tool_activity" in message
              ? message.tool_activity
              : null;
          if (activity) {
            return (
              <li key={id} className="min-w-0 space-y-2">
                <p
                  data-tool-state={activity.state}
                  className="flex items-center gap-2 px-1 text-xs text-muted-foreground"
                >
                  {activity.state === "started" ? (
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-3.5 shrink-0 motion-safe:animate-spin"
                    />
                  ) : activity.state === "failed" ? (
                    <CircleAlert
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-destructive"
                    />
                  ) : (
                    <Check aria-hidden="true" className="size-3.5 shrink-0" />
                  )}
                  <span>{text}</span>
                </p>
                {activity.tool === "create_proposal" &&
                  activity.state === "succeeded" &&
                  activity.proposal_version_id &&
                  renderProposal?.(activity.proposal_version_id, id)}
              </li>
            );
          }
          const mine =
            mediaPath === undefined &&
            author_kind !== "local_agent" &&
            "author_id" in message &&
            userId != null &&
            message.author_id === userId;
          return (
            <li
              key={id}
              className={`min-w-0 rounded-lg px-3 py-2 ${mine ? "ml-3 bg-ring/10" : "mr-3 bg-muted/50"}`}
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
              {mediaPath === undefined &&
              id === thread.pin.id &&
              editFirstNote ? (
                editFirstNote(text)
              ) : (
                <p className="whitespace-pre-wrap wrap-anywhere text-sm">
                  {text}
                </p>
              )}
              {screenshot &&
                (!mediaPath ||
                  (screenshot.image_url === `${mediaPath}/annotation` &&
                    screenshot.thumbnail_url ===
                      `${mediaPath}/annotation?thumbnail=true`)) &&
                (!("kind" in screenshot) ||
                  screenshot.kind === "screenshot") && (
                  <CommentImageLightbox
                    thumbnailSrc={screenshot.thumbnail_url}
                    originalSrc={screenshot.image_url}
                    alt="Scene annotation"
                    openLabel="Open scene annotation"
                    caption={text}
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
                      mediaPath={mediaPath}
                    />
                  ))}
                </ul>
              )}
              {linked_project && (
                <Link
                  href={`/projects/${encodeURIComponent(linked_project.project_id)}`}
                  prefetch={false}
                  className="mt-1 inline-block wrap-anywhere text-xs font-medium underline underline-offset-2"
                >
                  {linked_project.name}
                </Link>
              )}
            </li>
          );
        })}
        {statusText && (
          <li className="rounded-lg border border-dashed px-3 py-2 text-sm text-muted-foreground">
            {statusText}
          </li>
        )}
      </ol>
    </div>
  );
}
