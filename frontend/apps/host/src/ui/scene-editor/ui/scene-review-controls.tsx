"use client";
import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { usePointFrame } from "@camera-path/scene-runtime/viewport/viewport-provider";
import {
  useDesktopCommentSelection,
  useMobilePointSelection,
  useProjectId,
  useCameraState,
  usePlaybackState,
  useEditorTool,
  useHasPendingSceneProposal,
} from "@camera-path/store";
import { usePendingScenePreview } from "@camera-path/store/use-pending-scene-preview";
import { useSceneApplyHandoff } from "@camera-path/store/use-scene-apply-handoff";
import { useSceneReviewNotice } from "@camera-path/store/use-scene-review-notice";
import type { SceneReview } from "@camera-path/store/editor-store";
import { Button, FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { SceneComparison } from "@camera-path/ui-kit/scene-comparison";
import { useEffect, useLayoutEffect, useRef } from "react";

export function SceneReviewControls({
  review,
}: {
  review: SceneReview | null;
}) {
  const {
    setSceneReviewSide,
    setPendingScenePreviewSide,
    closeMobilePoint,
    endSceneReview,
    dismissSceneReviewNotice,
    expireSceneApplyNotice,
    retrySceneReviewRefresh,
    retrySceneApplyAssets,
  } = useEditorActions();
  const projectId = useProjectId();
  const { canEdit } = useAuth();
  const mobile = useMobileScene();
  const point = useMobilePointSelection();
  const pointFrame = usePointFrame();
  const desktop = useDesktopCommentSelection();
  const preview = usePendingScenePreview();
  const notice = useSceneReviewNotice();
  const handoff = useSceneApplyHandoff();
  const { playing } = usePlaybackState();
  const { cameraMode } = useCameraState();
  const { activeTool } = useEditorTool();
  const editorReview = canEdit ? review : null;
  const intent = editorReview?.intent;
  const target = mobile ? point : desktop;
  const selection = target?.kind === "comment" ? target : null;
  const hasProposal = useHasPendingSceneProposal(selection?.id);
  const pointComparison = mobile ? pointFrame?.comparison : undefined;
  const pendingStatus = selection && preview?.status.get(selection.id);
  const mobileTrajectory =
    mobile &&
    !!selection &&
    preview?.trajectoryOwner?.pinIds.includes(selection.id);
  const compact = mobileTrajectory && (playing || cameraMode !== "orbit");
  const canShow =
    !!editorReview ||
    (hasProposal && (!mobile || !!pointComparison || compact));
  const sheetTop = mobile ? pointFrame?.bottom : undefined;
  const raiseTimeline =
    mobileTrajectory &&
    !editorReview &&
    !compact &&
    pointComparison === "enabled" &&
    !!preview?.presentation.trajectory?.position_segments.length;
  const controlsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const controls = controlsRef.current;
    const viewport = controls?.parentElement;
    if (!controls || !viewport || sheetTop === undefined) return;
    const projectScene = raiseTimeline
      ? controls.closest<HTMLElement>("[data-project-scene]")
      : null;
    const measure = () => {
      const { bottom } = viewport.getBoundingClientRect();
      const inset = `${Math.max(0, bottom - sheetTop)}px`;
      controls.style.setProperty("--scene-point-sheet-inset", inset);
      if (projectScene) {
        // Keep the existing timeline's touch targets above the portaled sheet.
        projectScene.style.setProperty(
          "--mobile-trajectory-sheet-inset",
          inset,
        );
        controls.style.setProperty(
          "--scene-point-timeline-inset",
          "var(--project-timeline-inset,0px)",
        );
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    measure();
    return () => {
      observer.disconnect();
      controls.style.removeProperty("--scene-point-sheet-inset");
      controls.style.removeProperty("--scene-point-timeline-inset");
      projectScene?.style.removeProperty("--mobile-trajectory-sheet-inset");
    };
  }, [canShow, raiseTimeline, sheetTop]);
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
  const busy =
    canEdit && (notice?.kind === "pending" || notice?.kind === "uncertain");
  // Rejections are rendered only on the originating pin. Recovery must still
  // be reachable after a successful but ambiguously acknowledged Apply hides it.
  const showNotice =
    canEdit && notice && (busy || notice.kind === "applied" || !notice.pinId);
  const appliedNotice = canEdit && notice?.kind === "applied" ? notice : null;
  useEffect(() => {
    if (!appliedNotice) return;
    const timer = setTimeout(() => expireSceneApplyNotice(appliedNotice), 5000);
    return () => clearTimeout(timer);
  }, [appliedNotice, expireSceneApplyNotice]);
  return (
    <>
      {canShow && (
        <div
          ref={controlsRef}
          className="absolute bottom-[calc(max(var(--project-timeline-inset,0px),var(--scene-point-sheet-inset,0px)+var(--scene-point-timeline-inset,0px))+var(--spacing)*3)] left-1/2 flex -translate-x-1/2 items-center gap-1 group-has-[[data-scene-annotation]]/viewport:invisible"
          style={{ zIndex: FLOATING_PANEL_Z_INDEX + 1 }}
        >
          {editorReview ? (
            <>
              {!editorReview.snapshot && (
                <span
                  role="status"
                  className="rounded-lg bg-background/80 px-2 py-1 text-xs"
                >
                  Preparing review…
                </span>
              )}
              <SceneComparison
                before={!editorReview.after}
                disabled={!editorReview.snapshot}
                onChange={(side) =>
                  setSceneReviewSide(editorReview.intent, side)
                }
              />
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => endSceneReview(editorReview.intent)}
              >
                Close review
              </Button>
            </>
          ) : (
            selection && (
              <>
                <SceneComparison
                  before={preview?.before === selection}
                  disabled={
                    busy ||
                    pointComparison === "disabled" ||
                    ((playing || cameraMode !== "orbit") &&
                      !preview?.presentation.trajectory) ||
                    activeTool !== null ||
                    pendingStatus?.state !== "included"
                  }
                  onChange={(side) =>
                    setPendingScenePreviewSide(selection, side)
                  }
                />
                {compact && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="shrink-0 whitespace-nowrap"
                    onClick={() => closeMobilePoint(selection)}
                  >
                    Close review
                  </Button>
                )}
              </>
            )
          )}
        </div>
      )}
      {canEdit && (showNotice || handoff?.assetRecovery) && (
        <div
          className="absolute top-3 left-1/2 flex w-max max-w-[90%] -translate-x-1/2 flex-wrap items-center gap-2 rounded-lg border bg-background/90 p-2 text-xs shadow-sm"
          style={{ zIndex: FLOATING_PANEL_Z_INDEX + 1 }}
        >
          {showNotice && (
            <span role={notice.kind === "uncertain" ? "alert" : "status"}>
              {notice.text}
            </span>
          )}
          {handoff?.assetRecovery === "refreshing" && (
            <span role="status">Refreshing saved scene assets…</span>
          )}
          {handoff?.assetRecovery === "retry" && (
            <>
              <span role="alert">
                Saved scene assets could not load. The preview is still visible.
              </span>
              <Button
                type="button"
                size="sm"
                onClick={() => void retrySceneApplyAssets(handoff)}
              >
                Retry assets
              </Button>
            </>
          )}
          {showNotice &&
            (notice.kind === "uncertain" ? (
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
            ))}
        </div>
      )}
    </>
  );
}
