"use client";

import { useEditorActions } from "@camera-path/actions";
import { useCommentPinMutation } from "@camera-path/actions/mutations/comment-pins/use-comment-pin-mutation";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useDesktopCommentSelection } from "@camera-path/store";
import { FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { useEffect, useRef } from "react";
import { MOBILE_POINT_MARKER_SIZE } from "../constants";
import { DesktopCommentPanel } from "./desktop-comment-panel";
import { DesktopCommentRecovery } from "./desktop-comment-recovery";
import { DesktopCommentThread } from "./desktop-comment-thread";
import { useDesktopCommentSubmission } from "./use-desktop-comment-submission";

export function DesktopCommentOverlay() {
  const mobile = useMobileScene();
  const { canEdit } = useAuth();
  const selection = useDesktopCommentSelection();
  const { closeDesktopComment, closeDeletedDesktopComment } =
    useEditorActions();
  const submission = useDesktopCommentSubmission(canEdit);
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
    return canEdit && (submission.attempt || submission.deletedPin) ? (
      <div
        className="absolute top-3 left-3 w-[min(22rem,55%)] rounded-xl border bg-background p-3"
        style={{ zIndex: FLOATING_PANEL_Z_INDEX }}
      >
        <DesktopCommentRecovery
          attempt={submission.attempt}
          deletedPin={submission.deletedPin}
          onDismiss={submission.dismissDeletedPin}
          onRetry={() => void submission.retry()}
        />
      </div>
    ) : null;
  }

  const draft = selection.kind === "surface" ? selection : null;
  const pin =
    selection.kind === "comment" && pins.data?.status === 200
      ? pins.data.data.find((item) => item.id === selection.id)
      : undefined;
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
    <DesktopCommentPanel
      title={draft ? "New comment" : "Comment thread"}
      position={draft?.hit.position ?? pin?.position}
      markerHalfExtent={MOBILE_POINT_MARKER_SIZE[selection.kind] / 2}
      returnFocusId={
        selection.kind === "comment"
          ? `desktop-comment-pin-${selection.id}`
          : undefined
      }
      onClose={() => closeDesktopComment(selection)}
      onDelete={canEdit && pin ? deletePin : undefined}
      deleting={deletion.isPending}
    >
      {deleteError && (
        <p role="alert" className="shrink-0 px-3 pt-2 text-xs text-destructive">
          {deleteError}
        </p>
      )}
      <DesktopCommentThread
        key={
          selection.kind === "comment"
            ? `pin:${selection.id}:${canEdit}`
            : `draft:${selection.hit.position.join(",")}`
        }
        selection={selection}
        pin={pin}
        canEdit={canEdit}
        submission={submission}
      />
    </DesktopCommentPanel>
  );
}
