"use client";

import { Button } from "@camera-path/ui-kit";
import type { CommentAttempt } from "./use-comment-submission";

interface CommentRecoveryProps {
  attempt: CommentAttempt | undefined;
  deletedPin: boolean;
  onDismiss: () => void;
  onRetry: () => void;
}

export function CommentRecovery({
  attempt,
  deletedPin,
  onDismiss,
  onRetry,
}: CommentRecoveryProps) {
  if (deletedPin) {
    return (
      <div className="space-y-1 text-xs">
        <p role="alert" className="text-muted-foreground">
          The original comment pin no longer exists. You can send a new comment.
        </p>
        <Button type="button" size="sm" variant="outline" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    );
  }
  if (!attempt) return null;
  if (attempt.pending) {
    return (
      <p role="status" className="text-xs">
        Saving comment…
      </p>
    );
  }
  const { text, file_attachments } = attempt.submission.body;
  return (
    <div className="space-y-1 text-xs">
      <p role="alert" className="text-destructive">
        Could not confirm the save. Retry the original comment before sending
        another one.
      </p>
      <p className="line-clamp-2 wrap-anywhere" title={text}>
        “{text}”
      </p>
      {file_attachments?.length ? (
        <p className="line-clamp-2 wrap-anywhere">
          Files in original send:{" "}
          {file_attachments.map(({ filename }) => filename).join(", ")}
        </p>
      ) : null}
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        Retry original comment
      </Button>
    </div>
  );
}
