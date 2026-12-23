"use client";

import { Button } from "@camera-path/ui-kit";
import { COMMENT_SEND_ERRORS } from "./comment-file-limits";
import { CommentLinkRepair } from "./comment-link-repair";
import type { CommentAttempt, CommentLinkEdit } from "./use-comment-submission";

export function CommentSubmissionReview({
  review,
  onReopen,
  onSend,
  onRepair,
  onDiscard,
  disabled,
  pending,
}: {
  review: CommentAttempt;
  onReopen?: () => void;
  onSend?: () => void;
  onRepair?: (repair: CommentLinkEdit) => Promise<string | undefined>;
  onDiscard: () => void;
  disabled?: boolean;
  pending?: boolean;
}) {
  const { text, file_attachments, annotation, linked_project_id } =
    review.submission.body;
  const initial = review.submission.kind === "create";
  const label = initial ? "comment draft" : "reply";
  const unavailable = review.unavailableLink;
  const files = file_attachments?.length ? (
    <ul aria-label="Recovered files" className="wrap-anywhere">
      {file_attachments.map(({ filename }, index) => (
        <li key={`${index}:${filename}`}>{filename}</li>
      ))}
    </ul>
  ) : null;
  const screenshot = annotation && (
    // eslint-disable-next-line @next/next/no-img-element -- preview the exact local PNG.
    <img
      src={`data:image/png;base64,${annotation.png_base64}`}
      alt="Recovered annotated screenshot"
      className="max-h-28 max-w-full object-contain"
    />
  );
  return (
    <section
      aria-label={initial ? "Recovered comment draft" : "Recovered reply"}
      className="space-y-2 text-xs"
    >
      <p role="alert" className="text-destructive">
        {unavailable
          ? COMMENT_SEND_ERRORS["project-unavailable"]
          : `The scene changed before this ${label} was saved.`}{" "}
        {unavailable && onRepair
          ? "Edit the recovered draft here."
          : onSend
            ? "Review it here before sending again."
            : onReopen
              ? initial
                ? "Reopen the original draft to review it."
                : "Reopen the original comment to review it."
              : "Close this comment, then reopen the original to review it."}
      </p>
      <p className="max-h-24 overflow-y-auto whitespace-pre-wrap wrap-anywhere">
        {text}
      </p>
      {!unavailable && linked_project_id && (
        <p className="wrap-anywhere">Linked project ID: {linked_project_id}</p>
      )}
      {files}
      {!unavailable && onSend && screenshot}
      <div className="flex flex-wrap gap-1">
        {onReopen && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={onReopen}
          >
            {initial ? "Reopen original draft" : "Reopen original comment"}
          </Button>
        )}
        {!unavailable && onSend && (
          <Button type="button" size="sm" disabled={disabled} onClick={onSend}>
            {initial ? "Send recovered comment" : "Send recovered reply"}
          </Button>
        )}
        {unavailable && onRepair && (
          <CommentLinkRepair
            key={review.submission.body.client_message_id}
            title={`Edit recovered ${label}`}
            text={text}
            unavailableId={linked_project_id}
            disabled={disabled}
            pending={pending}
            onSend={onRepair}
          >
            {files}
            {screenshot}
          </CommentLinkRepair>
        )}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={onDiscard}
        >
          Discard recovered {label}
        </Button>
      </div>
    </section>
  );
}
