"use client";
import { useEditorActions } from "@camera-path/actions";
import { usePendingScenePreview } from "@camera-path/store/use-pending-scene-preview";
import {
  useCameraState,
  useEditorTool,
  usePlaybackState,
  useSceneReviewNotice,
} from "@camera-path/store";
import type { DesktopCommentSelection } from "@camera-path/types/editor-state";
import { useCommentSceneReview } from "@camera-path/actions/use-comment-scene-review";
import {
  Button,
  ConfirmationDialog,
  CONTEXT_MENU_Z_INDEX,
} from "@camera-path/ui-kit";
import { SceneComparison } from "@camera-path/ui-kit/scene-comparison";
import { useRef, useState } from "react";

type Selection = Extract<DesktopCommentSelection, { kind: "comment" }>;

export function CommentSceneReviewButton({
  selection,
  layout,
  disabled,
}: {
  selection: Selection;
  layout: "desktop" | "mobile";
  disabled: boolean;
}) {
  const actions = useEditorActions();
  const preview = usePendingScenePreview();
  const notice = useSceneReviewNotice();
  const { confirm } = useCommentSceneReview();
  const { cameraMode } = useCameraState();
  const { playing } = usePlaybackState();
  const { activeTool } = useEditorTool();
  const status = preview?.status.get(selection.id);
  const stamp = preview?.presentation;
  const [confirmation, setConfirmation] = useState<typeof stamp>();
  const [checking, setChecking] = useState(false);
  const applyButton = useRef<HTMLButtonElement>(null);
  const blocked =
    disabled ||
    checking ||
    cameraMode !== "orbit" ||
    playing ||
    activeTool !== null ||
    notice?.kind === "pending" ||
    notice?.kind === "uncertain";
  const included = status?.state === "included";
  const ready = included && !!preview?.rendered && !preview.before && !blocked;
  const conflict = status && status.state !== "included" ? status.reason : null;
  const rejection =
    notice?.kind === "rejected" && notice.pinId === selection.id
      ? notice
      : null;
  if (!status && !rejection && layout !== "mobile") return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-1.5">
      {layout === "mobile" && (
        <div className="flex w-full justify-center">
          <SceneComparison
            before={preview?.before === selection}
            disabled={blocked || !included}
            onChange={(side) =>
              actions.setPendingScenePreviewSide(selection, side)
            }
          />
        </div>
      )}
      {conflict && (
        <p role="status" className="w-full text-xs text-destructive">
          <strong>Conflict:</strong> {conflict}
        </p>
      )}
      {rejection && (
        <div className="flex w-full items-center gap-2">
          <p role="alert" className="text-xs text-destructive">
            {rejection.conflict ? "Conflict: " : ""}
            {rejection.text}
          </p>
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
      {status && (
        <Button
          ref={applyButton}
          type="button"
          size="sm"
          disabled={!ready}
          onClick={() => setConfirmation(stamp)}
        >
          Apply
        </Button>
      )}
      {included && !preview?.rendered && !preview?.before && !blocked && (
        <span role="status" className="text-xs text-muted-foreground">
          Waiting for After to render…
        </span>
      )}
      <ConfirmationDialog
        open={!!confirmation && confirmation === stamp && ready}
        onOpenChange={(open) => {
          if (!open) setConfirmation(undefined);
        }}
        title="Apply reviewed scene proposal?"
        description="This saves only the change from this thread. The pin leaves the scene; its thread and files are kept."
        confirmLabel="Apply reviewed changes"
        returnFocusRef={applyButton}
        zIndex={CONTEXT_MENU_Z_INDEX + 8}
        onConfirm={() => {
          if (!confirmation || confirmation !== stamp || !ready) return;
          setChecking(true);
          setConfirmation(undefined);
          void confirm(confirmation, selection).finally(() =>
            setChecking(false),
          );
        }}
      />
    </div>
  );
}
