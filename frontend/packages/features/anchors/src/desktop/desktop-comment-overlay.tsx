"use client";

import {
  useEditorActions,
  usePendingCommentConversionPosition,
} from "@camera-path/actions";
import { useCommentPinMutation } from "@camera-path/actions/mutations/comment-pins/use-comment-pin-mutation";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { mapGroupPresentationPoint } from "@camera-path/scene-runtime/interaction/map-group-presentation-point";
import {
  mapTimelineCommentPoint,
  useTimelineCommentOffsets,
} from "@camera-path/scene-runtime/viewport/timeline-comment-offsets";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useGroupPresentationOffsets } from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  useDesktopCommentPanelSide,
  useDesktopCommentSelection,
} from "@camera-path/store";
import { useSceneReviewActive } from "@camera-path/store";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import { cn } from "@camera-path/ui-kit/lib/cn";
import { FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { useEffect, useLayoutEffect, useRef } from "react";
import { MOBILE_POINT_MARKER_SELECTED_HALF_EXTENT } from "../constants";

import { CommentRecovery } from "../comments/comment-recovery";
import { CommentSubmissionReview } from "../comments/comment-submission-review";
import { useCommentComposerHandoff } from "../comments/use-comment-composer-handoff";
import { DesktopCommentThread } from "./desktop-comment-thread";
import { useCommentSubmission } from "../comments/use-comment-submission";

export function DesktopCommentOverlay() {
  const mobile = useMobileScene();
  const { canEdit, userId } = useAuth();
  const owner = canEdit ? userId : null;
  const selection = useDesktopCommentSelection();
  const offsets = useGroupPresentationOffsets();
  const dropOffsets = useTimelineCommentOffsets();
  const review = useSceneReviewActive();
  const side = useDesktopCommentPanelSide();
  const pendingPosition = usePendingCommentConversionPosition(
    selection?.kind === "comment" ? selection.id : undefined,
  );
  const {
    closeDesktopComment,
    closeDeletedDesktopComment,
    completeDesktopComment,
    selectDesktopComment,
    setDesktopCommentPanelSide,
  } = useEditorActions();
  const committedSelection = useRef(selection);
  const completedDraftPin = useRef<string | undefined>(undefined);
  const composer = useCommentComposerHandoff(selection);
  const submission = useCommentSubmission<DesktopCommentSelection>(
    owner,
    "desktop",
    (draft, pin, { preserveDraft, editorGeneration }) => {
      if (draft.kind !== "surface") return;
      if (preserveDraft) {
        composer.toSavedPin(
          () => completeDesktopComment(draft, pin.id),
          editorGeneration,
        );
        return;
      }
      if (committedSelection.current === draft)
        completedDraftPin.current = pin.id;
      completeDesktopComment(draft, pin.id);
    },
    closeDesktopComment,
  );
  useLayoutEffect(() => {
    committedSelection.current = selection;
    // The keyed thread has already read the handoff in its layout effect.
    completedDraftPin.current = undefined;
  }, [selection]);
  const deletion = useCommentPinMutation({
    onDeleteConfirmed: closeDeletedDesktopComment,
  });
  const deleting = useRef(false);
  const pins = useCommentPins(!mobile && selection?.kind === "comment");
  const available = !mobile && (selection?.kind !== "surface" || canEdit);
  useEffect(() => {
    if (!available && selection) closeDesktopComment(selection);
  }, [available, closeDesktopComment, selection]);
  if (!available) return null;
  if (!selection) {
    return canEdit &&
      (submission.attempt ||
        submission.deletedPin ||
        submission.confirmedGroupSave ||
        submission.review ||
        submission.recoveryCopies.length > 0) ? (
      <div
        className={cn(
          "absolute top-3 w-[min(22rem,55%)] rounded-xl border bg-background p-3",
          side === "left" ? "left-3" : "right-3",
        )}
        style={{ zIndex: FLOATING_PANEL_Z_INDEX }}
      >
        <CommentRecovery
          submission={submission}
          onRetry={() => void submission.retry()}
        />
        {submission.review && (
          <CommentSubmissionReview
            review={submission.review}
            disabled={!!review}
            onReopen={() =>
              submission.reopenReview((target) =>
                selectDesktopComment(target, {
                  fromCoordinates: true,
                  restoreDraft: true,
                }),
              )
            }
            onDiscard={submission.discardReview}
          />
        )}
      </div>
    ) : null;
  }

  const draft = selection.kind === "surface" ? selection : null;
  const pin =
    selection.kind === "comment" && pins.data?.status === 200
      ? pins.data.data.find((item) => item.id === selection.id)
      : undefined;
  const position = draft?.hit.position ?? pendingPosition ?? pin?.position;
  const placementId =
    draft?.hit.sceneObjectId ??
    (pin?.preview_proposal_id ? undefined : pin?.scene_object_id);
  function deletePin() {
    if (!canEdit || !pin || deleting.current) return;
    // Guard even clicks delivered before the disabled state has rendered.
    deleting.current = true;
    deletion.mutate(
      { kind: "delete", id: pin.id },
      {
        onSettled: () => {
          deleting.current = false;
        },
      },
    );
  }
  const deleteError =
    canEdit &&
    selection.kind === "comment" &&
    deletion.variables?.kind === "delete" &&
    deletion.variables.id === selection.id &&
    deletion.error
      ? deletion.error.message || "Could not delete the comment."
      : undefined;
  return (
    <DesktopCommentThread
      key={JSON.stringify([composer.key, owner, submission.editorGeneration])}
      selection={selection}
      pin={pin}
      canEdit={canEdit}
      carriedDraft={composer.carriedGeneration === submission.editorGeneration}
      submission={submission}
      isSaveHandoff={() =>
        selection.kind === "comment" &&
        selection.id === completedDraftPin.current
      }
      deleteError={deleteError}
      panel={{
        title: draft ? "New comment" : "Comment thread",
        side,
        onToggleSide: () =>
          setDesktopCommentPanelSide(side === "left" ? "right" : "left"),
        position:
          position &&
          mapTimelineCommentPoint(
            mapGroupPresentationPoint(
              position,
              offsets?.get(placementId ?? ""),
            ),
            dropOffsets?.get(placementId ?? ""),
          ),
        markerHalfExtent:
          MOBILE_POINT_MARKER_SELECTED_HALF_EXTENT[selection.kind],
        returnFocusId:
          selection.kind === "comment"
            ? `desktop-comment-pin-${selection.id}`
            : undefined,
        onClose: () => closeDesktopComment(selection),
        onDelete: canEdit && pin ? deletePin : undefined,
        deleting: deletion.isPending || review,
      }}
    />
  );
}
