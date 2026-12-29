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
    | "confirmedGroupSave"
    | "dismissConfirmedGroupSave"
    | "canCheckOriginal"
    | "checkOriginalReceipt"
    | "recoveryCopies"
    | "retireAttempt"
    | "dismissRecoveryCopy"
  >;
  onRetry: () => void;
  preparingGroupDraft?: boolean;
  onRestoreEditedDraft?: (id: string) => void;
  restoreOrdinarySurface?: boolean;
}

export function CommentRecovery({
  submission,
  onRetry,
  preparingGroupDraft,
  onRestoreEditedDraft,
  restoreOrdinarySurface = false,
}: CommentRecoveryProps) {
  const review = useSceneReviewActive();
  const {
    attempt,
    deletedPin,
    recoveryCopies,
    confirmedGroupSave,
    canCheckOriginal,
  } = submission;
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
            {attempt.savedPinId && attempt.receiptCheck !== "confirmed"
              ? "The original comment was saved. Check whether its pin is still active, or continue with a new comment."
              : attempt.receiptCheck === "confirmed"
                ? "The original comment was saved. You can continue with a new comment."
                : canCheckOriginal
                  ? "Could not confirm the save. Check the original save without sending it again, or continue with a new comment."
                  : attempt.assertDispatch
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
          {canCheckOriginal && (
            <>
              {attempt.receiptCheck && attempt.receiptCheck !== "confirmed" && (
                <p role="status">
                  {attempt.receiptCheck === "checking"
                    ? "Checking the original save…"
                    : attempt.receiptCheck === "absent"
                      ? attempt.savedPinId
                        ? "No active pin was found for the saved comment."
                        : "No saved comment was found. The original request may still complete."
                      : attempt.receiptCheck === "stale"
                        ? "The project changed while checking the original save. Check again or continue with a new comment."
                        : "Could not check the original save."}
                </p>
              )}
              {attempt.receiptCheck !== "confirmed" && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={!!review || attempt.receiptCheck === "checking"}
                  onClick={() => void submission.checkOriginalReceipt()}
                >
                  Check original save
                </Button>
              )}
            </>
          )}
          {!attempt.retired && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!!review || attempt.receiptCheck === "checking"}
              onClick={onRetry}
            >
              Retry original comment
            </Button>
          )}
          {(attempt.assertDispatch ||
            attempt.groupContact ||
            (attempt.surfaceCurrent && attempt.retired)) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                !!review ||
                Boolean(attempt.ownsSurfaceComposer && preparingGroupDraft)
              }
              onClick={submission.retireAttempt}
            >
              Continue with a new comment
            </Button>
          )}
        </>
      ) : null}
      {confirmedGroupSave && (
        <>
          <p role="status">The original comment was saved.</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={submission.dismissConfirmedGroupSave}
          >
            Dismiss confirmation
          </Button>
        </>
      )}
      {recoveryCopies.map(
        ({ id, text, attachments, editedDraft, wasSaved, ordinarySurface }) => (
          <div key={id} className="space-y-1">
            <p role="status" className="text-muted-foreground">
              {editedDraft
                ? ordinarySurface
                  ? "Newer unsent draft kept separately. Pick a fresh surface to restore it."
                  : "Newer unsent draft kept separately. Pick a fresh group surface to restore it."
                : wasSaved
                  ? "Original saved version kept below."
                  : "Original text kept below. Check the thread to see whether it was saved."}
            </p>
            <p className="max-h-24 overflow-auto whitespace-pre-wrap wrap-anywhere select-text">
              {text}
            </p>
            {attachments?.map(({ filename, content_base64 }, index) => (
              <a
                key={`${index}:${filename}`}
                className="block wrap-anywhere underline"
                href={`data:application/octet-stream;base64,${content_base64}`}
                download={filename}
              >
                Download original {filename}
              </a>
            ))}
            {editedDraft && (
              <>
                {editedDraft.files?.uploads.length ? (
                  <p>
                    Draft files:{" "}
                    {editedDraft.files.uploads
                      .map(({ filename }) => filename)
                      .join(", ")}
                  </p>
                ) : null}
                {editedDraft.screenshot && <p>Draft screenshot kept.</p>}
                {onRestoreEditedDraft &&
                  restoreOrdinarySurface === !!ordinarySurface && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!!review}
                      onClick={() => onRestoreEditedDraft(id)}
                    >
                      Restore newer draft here
                    </Button>
                  )}
              </>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => submission.dismissRecoveryCopy(id)}
            >
              {editedDraft
                ? "Dismiss newer draft"
                : attachments?.length
                  ? "Dismiss recovery copy"
                  : "Dismiss recovery text"}
            </Button>
          </div>
        ),
      )}
    </div>
  );
}
