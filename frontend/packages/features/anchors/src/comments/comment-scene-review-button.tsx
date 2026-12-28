"use client";
import { useEditorActions } from "@camera-path/actions";
import {
  useCameraState,
  useEditorTool,
  usePendingScenePreview,
  usePlaybackState,
  useSceneApplyHandoff,
  useSceneReviewNotice,
} from "@camera-path/store";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import { useCommentSceneReview } from "@camera-path/actions/use-comment-scene-review";
import { Button } from "@camera-path/ui-kit";
import { useRef, useState } from "react";
import { PipelineDraftComparison } from "./pipeline-draft-comparison";

type Selection = Extract<DesktopCommentSelection, { kind: "comment" }>;

export function CommentSceneReviewButton({
  selection,
  disabled,
  canApply,
  captureApplyGuard,
}: {
  selection: Selection;
  disabled: boolean;
  canApply: boolean;
  captureApplyGuard?: () => () => boolean;
}) {
  const actions = useEditorActions();
  const preview = usePendingScenePreview();
  const notice = useSceneReviewNotice();
  const handoff = useSceneApplyHandoff();
  const { confirm } = useCommentSceneReview();
  const { cameraMode } = useCameraState();
  const { playing } = usePlaybackState();
  const { activeTool } = useEditorTool();
  const status = preview?.status.get(selection.id);
  const stamp = preview?.presentation;
  const pipeline = preview?.pipelines?.get(selection.id);
  const [checking, setChecking] = useState(false);
  const applying = useRef(false);
  const blocked =
    disabled ||
    !!handoff ||
    checking ||
    cameraMode !== "orbit" ||
    playing ||
    activeTool !== null ||
    notice?.kind === "pending" ||
    notice?.kind === "uncertain";
  const included = status?.state === "included";
  const conflict = status && status.state !== "included" ? status.reason : null;
  const rejection =
    canApply &&
    notice?.kind === "rejected" &&
    notice.pinId === selection.id &&
    (!preview ||
      (notice.pair.etag === preview.etag &&
        notice.pair.revision === status?.revision))
      ? notice
      : null;
  const outcome =
    canApply && notice?.kind === "not-applied" && notice.pinId === selection.id
      ? notice
      : null;
  const ready =
    canApply &&
    included &&
    (!preview?.before || preview.before === selection) &&
    !blocked &&
    !rejection?.conflict;
  function applyChanges() {
    if (!ready || !stamp || applying.current) return;
    const mayDispatch = captureApplyGuard?.();
    if (mayDispatch && !mayDispatch()) return;
    // Close the same-turn gap before React can disable the button for preflight.
    applying.current = true;
    setChecking(true);
    void confirm(stamp, selection, mayDispatch).finally(() => {
      applying.current = false;
      setChecking(false);
    });
  }
  if ((!canApply && !conflict) || (!status && !rejection && !outcome))
    return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-1.5">
      {canApply && pipeline !== undefined && (
        <PipelineDraftComparison
          draft={pipeline}
          before={preview?.before === selection}
        />
      )}
      {conflict && !rejection?.conflict && (
        <p role="status" className="w-full text-xs text-destructive">
          <strong>Conflict:</strong> {conflict}
        </p>
      )}
      {(rejection || outcome) && (
        <div className="flex w-full items-center gap-2">
          {rejection ? (
            <p role="alert" className="text-xs text-destructive">
              {rejection.conflict ? "Conflict: " : ""}
              {rejection.text}
            </p>
          ) : (
            <p role="status" className="text-xs text-muted-foreground">
              {outcome?.text}
            </p>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={actions.dismissSceneReviewNotice}
          >
            Dismiss
          </Button>
        </div>
      )}
      {canApply && status && (
        <Button
          type="button"
          size="sm"
          disabled={!ready}
          onClick={applyChanges}
        >
          Apply changes
        </Button>
      )}
    </div>
  );
}
