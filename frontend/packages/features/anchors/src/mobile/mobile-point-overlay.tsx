"use client";

import { useEffect, useRef } from "react";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useEditorActions } from "@camera-path/actions";
import {
  useCameraState,
  useEditorTool,
  useMobilePointSelection,
  usePresentedMobilePoint,
  usePendingScenePreview,
  usePlaybackState,
} from "@camera-path/store";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useSceneEvent } from "@camera-path/scene-runtime/viewport/use-scene-event";
import { useViewportServices } from "@camera-path/scene-runtime/viewport/viewport-provider";
import type { MobilePointSelection } from "@camera-path/types/editor-state";
import { FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { CommentRecovery } from "../comments/comment-recovery";
import { CommentSubmissionReview } from "../comments/comment-submission-review";
import { useCommentComposerHandoff } from "../comments/use-comment-composer-handoff";
import { useCommentSubmission } from "../comments/use-comment-submission";
import { MobilePointSheet } from "./mobile-point-sheet";

export function MobilePointOverlay() {
  const mobile = useMobileScene();
  const orbit = useCameraState().cameraMode === "orbit";
  const { canEdit, userId } = useAuth();
  const owner = canEdit ? userId : null;
  const { playing } = usePlaybackState();
  const idle = useEditorTool().activeTool === null;
  const retainedSelection = useMobilePointSelection();
  const selection = usePresentedMobilePoint();
  const preview = usePendingScenePreview();
  const { setPointFrame } = useViewportServices();
  const { closeMobilePoint, completeMobileComment, selectMobilePoint } =
    useEditorActions();
  const composer = useCommentComposerHandoff(selection);
  const submission = useCommentSubmission<MobilePointSelection>(
    owner,
    "mobile",
    (draft, pin, { annotated, preserveDraft, editorGeneration }) => {
      if (draft.kind !== "surface") return;
      if (preserveDraft)
        composer.toSavedPin(
          () => completeMobileComment(draft, pin.id, { preserveDraft }),
          editorGeneration,
        );
      else if (annotated) completeMobileComment(draft, pin.id);
      else closeMobilePoint(draft);
    },
    closeMobilePoint,
  );
  const input = useRef<HTMLTextAreaElement>(null);
  useSceneEvent("focusMobilePoint", (point) => {
    if (selection === point) input.current?.focus({ preventScroll: true });
  });
  const available =
    mobile &&
    idle &&
    (selection?.kind === "comment" ||
      (!playing && (selection?.kind !== "surface" || canEdit)));
  // A comparison kept across camera mode changes owns the preview without a sheet.
  const presentingTrajectory =
    mobile &&
    idle &&
    (!selection || playing) &&
    retainedSelection?.kind === "comment" &&
    preview?.trajectoryOwner?.pinIds.includes(retainedSelection.id);
  useEffect(() => {
    if (
      (!available || !selection) &&
      !presentingTrajectory &&
      retainedSelection
    )
      closeMobilePoint(retainedSelection);
  }, [
    available,
    closeMobilePoint,
    presentingTrajectory,
    retainedSelection,
    selection,
  ]);

  if (!available || presentingTrajectory) return null;
  if (!selection) {
    return canEdit &&
      (submission.attempt ||
        submission.deletedPin ||
        submission.confirmedGroupSave ||
        submission.review ||
        submission.recoveryCopies.length > 0) ? (
      <div
        className="absolute top-16 left-3 right-3 rounded-xl border bg-background p-3"
        style={{ zIndex: FLOATING_PANEL_Z_INDEX }}
      >
        <CommentRecovery
          submission={submission}
          onRetry={() => void submission.retry()}
        />
        {submission.review && (
          <CommentSubmissionReview
            review={submission.review}
            onReopen={() =>
              submission.reopenReview((target) =>
                selectMobilePoint(target, { restoreDraft: true }),
              )
            }
            onDiscard={submission.discardReview}
          />
        )}
      </div>
    ) : null;
  }
  return (
    <MobilePointSheet
      key={JSON.stringify([composer.key, owner, submission.editorGeneration])}
      selection={selection}
      submission={submission}
      carriedDraft={composer.carriedGeneration === submission.editorGeneration}
      onClose={() => closeMobilePoint(selection)}
      inputRef={input}
      onFrameChange={orbit ? setPointFrame : undefined}
    />
  );
}
