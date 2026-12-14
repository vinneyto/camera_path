"use client";

import { Button } from "@camera-path/ui-kit";
import type { DesktopCommentSubmission } from "./use-desktop-comment-submission";

interface DesktopCommentRecoveryProps {
  attempt: NonNullable<DesktopCommentSubmission["attempt"]>;
  onRetry: () => void;
}

export function DesktopCommentRecovery({
  attempt,
  onRetry,
}: DesktopCommentRecoveryProps) {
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
