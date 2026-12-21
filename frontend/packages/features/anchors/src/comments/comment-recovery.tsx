"use client";

import { Button } from "@camera-path/ui-kit";
import { useSceneReviewActive } from "@camera-path/store";
import type { CommentSubmission } from "./use-comment-submission";
import type {
  DesktopCommentSelection,
  MobilePointSelection,
} from "@camera-path/types/editor-state";

interface CommentRecoveryProps {
  submission: Pick<
    CommentSubmission<DesktopCommentSelection | MobilePointSelection>,
    | "attempt"
    | "deletedPin"
    | "dismissDeletedPin"
    | "recoveryCopies"
    | "retireAttempt"
    | "dismissRecoveryCopy"
  >;
  onRetry: () => void;
}

export function CommentRecovery({ submission, onRetry }: CommentRecoveryProps) {
  const review = useSceneReviewActive();
  const { attempt, deletedPin, recoveryCopies } = submission;
  return (
    <div className="space-y-1 text-xs">
      {deletedPin ? (
        <>
          <p role="alert" className="text-muted-foreground">
            The original comment pin no longer exists. You can send a new
            comment.
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={submission.dismissDeletedPin}
          >
            Dismiss
          </Button>
        </>
      ) : attempt?.pending ? (
        <p role="status">Saving comment…</p>
      ) : attempt ? (
        <>
          <p role="alert" className="text-destructive">
            {attempt.assertDispatch
              ? "Could not confirm the save. Check the thread to see whether it was saved before sending the same text again."
              : "Could not confirm the save. Retry the original comment before sending another one."}
          </p>
          <p
            className="line-clamp-2 wrap-anywhere"
            title={attempt.submission.body.text}
          >
            “{attempt.submission.body.text}”
          </p>
          {attempt.submission.body.file_attachments?.length ? (
            <p className="line-clamp-2 wrap-anywhere">
              Files in original send:{" "}
              {attempt.submission.body.file_attachments
                .map(({ filename }) => filename)
                .join(", ")}
            </p>
          ) : null}
          {!attempt.retired && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!!review}
              onClick={onRetry}
            >
              Retry original comment
            </Button>
          )}
          {attempt.assertDispatch && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!!review}
              onClick={submission.retireAttempt}
            >
              Continue with a new comment
            </Button>
          )}
        </>
      ) : null}
      {recoveryCopies.map(({ id, text }) => (
        <div key={id} className="space-y-1">
          <p role="status" className="text-muted-foreground">
            Original text kept below. Check the thread to see whether it was
            saved.
          </p>
          <p className="max-h-24 overflow-auto whitespace-pre-wrap wrap-anywhere select-text">
            {text}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => submission.dismissRecoveryCopy(id)}
          >
            Dismiss recovery text
          </Button>
        </div>
      ))}
    </div>
  );
}
