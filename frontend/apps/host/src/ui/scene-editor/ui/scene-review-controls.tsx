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
import { useSceneProposalApplyRecovery } from "@camera-path/store/use-scene-proposal-apply-recovery";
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
    endSceneReview,
    dismissSceneReviewNotice,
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
  const recovery = useSceneProposalApplyRecovery();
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
  const canShow =
    !!editorReview || (hasProposal && (!mobile || !!pointComparison));
  const sheetTop = mobile ? pointFrame?.bottom : undefined;
  const controlsRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const controls = controlsRef.current;
    const viewport = controls?.parentElement;
    if (!controls || !viewport || sheetTop === undefined) return;
    const measure = () => {
      const { bottom } = viewport.getBoundingClientRect();
      controls.style.setProperty(
        "--scene-point-sheet-inset",
        `${Math.max(0, bottom - sheetTop)}px`,
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    measure();
    return () => {
      observer.disconnect();
      controls.style.removeProperty("--scene-point-sheet-inset");
    };
  }, [canShow, sheetTop]);
  useEffect(() => {
    if (!intent || intent.versionId) return;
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
  return (
    <>
      {canShow && (
        <div
          ref={controlsRef}
          className="absolute bottom-[calc(max(var(--project-timeline-inset,0px),var(--scene-point-sheet-inset,0px))+var(--spacing)*3)] left-1/2 flex -translate-x-1/2 items-center gap-1 group-has-[[data-scene-annotation]]/viewport:invisible"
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
              {!editorReview.intent.versionId && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => endSceneReview(editorReview.intent)}
                >
                  Close review
                </Button>
              )}
            </>
          ) : (
            selection && (
              <SceneComparison
                before={preview?.before === selection}
                disabled={
                  busy ||
                  pointComparison === "disabled" ||
                  playing ||
                  cameraMode !== "orbit" ||
                  activeTool !== null ||
                  pendingStatus?.state !== "included"
                }
                onChange={(side) => setPendingScenePreviewSide(selection, side)}
              />
            )
          )}
        </div>
      )}
      {canEdit &&
        (showNotice || handoff?.assetRecovery || recovery.length > 0) && (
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
                  Saved scene assets could not load. The preview is still
                  visible.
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
            {recovery.map((target) => (
              <div
                className="flex w-full items-center gap-2"
                key={JSON.stringify([target.pinId, target.versionId])}
              >
                <span role={target.acknowledged ? "status" : "alert"}>
                  {target.acknowledged
                    ? "Proposal applied. Could not refresh the saved scene."
                    : "Apply could not be verified. Refresh its status without applying again."}
                </span>
                <Button
                  type="button"
                  size="sm"
                  disabled={target.refreshing}
                  onClick={() =>
                    void retrySceneReviewRefresh(projectId, target)
                  }
                >
                  Retry refresh
                </Button>
              </div>
            ))}
          </div>
        )}
    </>
  );
}
