"use client";

import { Button } from "@camera-path/ui-kit";
import type { CommentAttempt } from "./use-comment-submission";

export function CommentReplyReview({
  review,
  onReopen,
  onSend,
  onDiscard,
  disabled,
}: {
  review: CommentAttempt;
  onReopen?: () => void;
  onSend?: () => void;
  onDiscard: () => void;
  disabled?: boolean;
}) {
  const { text, file_attachments, annotation } = review.submission.body;
  return (
    <section aria-label="Recovered reply" className="space-y-2 text-xs">
      <p role="alert" className="text-destructive">
        The scene changed before this reply was saved.{" "}
        {onSend
          ? "Review it here before sending again."
          : onReopen
            ? "Reopen the original comment to review it."
            : "Close this comment, then reopen the original to review it."}
      </p>
      <p className="max-h-24 overflow-y-auto whitespace-pre-wrap wrap-anywhere">
        {text}
      </p>
      {file_attachments?.length ? (
        <ul aria-label="Recovered files" className="wrap-anywhere">
          {file_attachments.map(({ filename }, index) => (
            <li key={`${index}:${filename}`}>{filename}</li>
          ))}
        </ul>
      ) : null}
      {onSend && annotation && (
        // eslint-disable-next-line @next/next/no-img-element -- preview the exact local PNG.
        <img
          src={`data:image/png;base64,${annotation.png_base64}`}
          alt="Recovered annotated screenshot"
          className="max-h-28 max-w-full object-contain"
        />
      )}
      <div className="flex flex-wrap gap-1">
        {onReopen && (
          <Button type="button" size="sm" variant="outline" onClick={onReopen}>
            Reopen original comment
          </Button>
        )}
        {onSend && (
          <Button type="button" size="sm" disabled={disabled} onClick={onSend}>
            Send recovered reply
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" onClick={onDiscard}>
          Discard recovered reply
        </Button>
      </div>
    </section>
  );
}
