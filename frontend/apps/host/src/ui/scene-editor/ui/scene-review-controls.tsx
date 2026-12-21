"use client";
import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import {
  useDesktopCommentSelection,
  useProjectId,
  useCameraState,
  usePlaybackState,
  useEditorTool,
} from "@camera-path/store";
import { usePendingScenePreview } from "@camera-path/store/use-pending-scene-preview";
import { useSceneReviewNotice } from "@camera-path/store/use-scene-review-notice";
import type { SceneReview } from "@camera-path/store/editor-store";
import { Button, FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { SceneComparison } from "@camera-path/ui-kit/scene-comparison";
import { useEffect } from "react";

export function SceneReviewControls({
  review,
}: {
  review: SceneReview | null;
}) {
  const {
    setSceneReviewSide,
    setPendingScenePreviewSide,
    endSceneReview,
    dismissSceneReviewNotice,
    retrySceneReviewRefresh,
  } = useEditorActions();
  const projectId = useProjectId();
  const { canEdit } = useAuth();
  const mobile = useMobileScene();
  const desktop = useDesktopCommentSelection();
  const preview = usePendingScenePreview();
  const notice = useSceneReviewNotice();
  const { playing } = usePlaybackState();
  const { cameraMode } = useCameraState();
  const { activeTool } = useEditorTool();
  const intent = review?.intent;
  useEffect(() => {
    if (!intent) return;
    function escape(event: KeyboardEvent) {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        !intent ||
        intent.signal.aborted
      )
        return;
      event.preventDefault();
      endSceneReview(intent);
    }
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, [intent, endSceneReview]);
  if (!canEdit) return null;
  const selection = !mobile && desktop?.kind === "comment" ? desktop : null;
  const busy = notice?.kind === "pending" || notice?.kind === "uncertain";
  // Rejections are rendered only on the originating pin. Recovery must still
  // be reachable after a successful but ambiguously acknowledged Apply hides it.
  const showNotice =
    notice && (busy || notice.kind === "applied" || !notice.pinId);
  return (
    <>
      {(selection || review) && (
        <div
          className="absolute bottom-[calc(var(--project-timeline-inset,0px)+var(--spacing)*3)] left-1/2 flex -translate-x-1/2 items-center gap-1 group-has-[[data-scene-annotation]]/viewport:invisible"
          style={{ zIndex: FLOATING_PANEL_Z_INDEX + 1 }}
        >
          {review ? (
            <>
              {!review.snapshot && (
                <span
                  role="status"
                  className="rounded-lg bg-background/80 px-2 py-1 text-xs"
                >
                  Preparing review…
                </span>
              )}
              <SceneComparison
                before={!review.after}
                disabled={!review.snapshot}
                onChange={(side) => setSceneReviewSide(review.intent, side)}
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => endSceneReview(review.intent)}
              >
                Close review
              </Button>
            </>
          ) : (
            selection && (
              <SceneComparison
                before={preview?.before === selection}
                disabled={
                  busy ||
                  playing ||
                  cameraMode !== "orbit" ||
                  activeTool !== null ||
                  preview?.status.get(selection.id)?.state !== "included"
                }
                onChange={(side) => setPendingScenePreviewSide(selection, side)}
              />
            )
          )}
        </div>
      )}
      {showNotice && (
        <div
          className="absolute top-3 left-1/2 flex w-max max-w-[90%] -translate-x-1/2 flex-wrap items-center gap-2 rounded-lg border bg-background/90 p-2 text-xs shadow-sm"
          style={{ zIndex: FLOATING_PANEL_Z_INDEX + 1 }}
        >
          <span role={notice.kind === "uncertain" ? "alert" : "status"}>
            {notice.text}
          </span>
          {notice.kind === "uncertain" ? (
            <Button
              type="button"
              size="sm"
              onClick={() => void retrySceneReviewRefresh(projectId)}
            >
              Retry refresh
            </Button>
          ) : (
            notice.kind !== "pending" && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={dismissSceneReviewNotice}
              >
                Dismiss
              </Button>
            )
          )}
        </div>
      )}
    </>
  );
}
