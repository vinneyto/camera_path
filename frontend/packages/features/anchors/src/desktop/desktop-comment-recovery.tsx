"use client";

import { Button } from "@camera-path/ui-kit";
import type { DesktopCommentSubmission } from "./use-desktop-comment-submission";

interface DesktopCommentRecoveryProps {
  attempt: DesktopCommentSubmission["attempt"];
  deletedPin: boolean;
  onDismiss: () => void;
  onRetry: () => void;
}

export function DesktopCommentRecovery({
  attempt,
  deletedPin,
  onDismiss,
  onRetry,
}: DesktopCommentRecoveryProps) {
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
  const { text, mode } = attempt.submission.body;
  return (
    <div className="space-y-1 text-xs">
      <p role="alert" className="text-destructive">
        Could not confirm the save. Retry the original comment before sending
        another one.
      </p>
      <p className="line-clamp-2 wrap-anywhere" title={text}>
        {mode === "start_fixing_now" ? "Start fixing now" : "Add message"}: “
        {text}”
      </p>
      <Button type="button" size="sm" variant="outline" onClick={onRetry}>
        Retry original comment
      </Button>
    </div>
  );
}
