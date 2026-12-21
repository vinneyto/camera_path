"use client";

import { useEffect, useRef } from "react";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useEditorActions } from "@camera-path/actions";
import {
  useCameraState,
  useCommentScenePreview,
  useEditorTool,
  useMobilePointSelection,
  usePlaybackState,
} from "@camera-path/store";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import { FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { CommentRecovery } from "../comments/comment-recovery";
import { CommentReplyReview } from "../comments/comment-reply-review";
import { useCommentSubmission } from "../comments/use-comment-submission";
import { MobilePointSheet } from "./mobile-point-sheet";

export function MobilePointOverlay() {
  const mobile = useMobileScene();
  const orbit = useCameraState().cameraMode === "orbit";
  const { canEdit, userId } = useAuth();
  const owner = canEdit ? userId : null;
  const { playing } = usePlaybackState();
  const idle = useEditorTool().activeTool === null;
  const selection = useMobilePointSelection();
  const restoring = useCommentScenePreview()?.restoring;
  const { setPointFrame } = useViewportServices();
  const { closeMobilePoint, completeMobileComment, selectMobilePoint } =
    useEditorActions();
  const submission = useCommentSubmission<MobilePointSelection>(
    owner,
    (draft, pin, annotated) => {
      if (draft.kind !== "surface") return;
      if (annotated) completeMobileComment(draft, pin.id);
      else closeMobilePoint(draft);
    },
  );
  const input = useRef<HTMLTextAreaElement>(null);
  useSceneEvent("focusMobilePoint", (point) => {
    if (selection === point) input.current?.focus({ preventScroll: true });
  });
  const available =
    (mobile || restoring) &&
    orbit &&
    idle &&
    !playing &&
    (selection?.kind !== "surface" || canEdit);
  useEffect(() => {
    if (!available && selection) closeMobilePoint(selection);
  }, [available, closeMobilePoint, selection]);

  if (!available) return null;
  if (!selection) {
    return canEdit &&
      (submission.attempt || submission.deletedPin || submission.review) ? (
      <div
        className="absolute top-16 left-3 right-3 rounded-xl border bg-background p-3"
        style={{ zIndex: FLOATING_PANEL_Z_INDEX }}
      >
        <CommentRecovery
          attempt={submission.attempt}
          deletedPin={submission.deletedPin}
          onDismiss={submission.dismissDeletedPin}
          onRetry={() => void submission.retry()}
        />
        {submission.review && (
          <CommentReplyReview
            review={submission.review}
            onReopen={() => {
              if (submission.review)
                selectMobilePoint(submission.review.selection);
            }}
            onDiscard={submission.discardReview}
          />
        )}
      </div>
    ) : null;
  }
  return (
    <MobilePointSheet
      key={JSON.stringify([
        owner,
        selection.kind,
        selection.kind === "comment"
          ? selection.id
          : (selection.browserDraft?.id ?? [
              selection.modelId,
              selection.hit.position,
            ]),
      ])}
      selection={selection}
      submission={submission}
      onClose={() => closeMobilePoint(selection)}
      inputRef={input}
      onFrameChange={setPointFrame}
    />
  );
}
