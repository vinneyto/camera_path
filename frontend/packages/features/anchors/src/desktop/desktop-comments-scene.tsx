"use client";

import { useEditorActions } from "@camera-path/actions";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { SurfaceTargetRing } from "@camera-path/scene-runtime/three/surface-target-ring";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import {
  useCameraState,
  useDesktopCommentSelection,
  useEditorTool,
  usePlaybackState,
} from "@camera-path/store";
import { Suspense } from "react";
import { MobilePointMarker } from "../mobile/mobile-point-marker";
import { useDesktopCommentPlacement } from "./use-desktop-comment-placement";

export function DesktopCommentsScene() {
  const mobile = useMobileScene();
  const { canEdit } = useAuth();
  const { cameraMode } = useCameraState();
  const { playing } = usePlaybackState();
  const { activeTool } = useEditorTool();
  const selection = useDesktopCommentSelection();
  const { selectDesktopComment } = useEditorActions();
  const show = !mobile && cameraMode === "orbit" && !playing;
  const query = useCommentPins(show);
  const preview = useDesktopCommentPlacement(
    show &&
      canEdit &&
      activeTool === "comment" &&
      selection?.kind !== "surface",
    selectDesktopComment,
  );
  if (!show) return null;
  const pins = query.data?.status === 200 ? query.data.data : [];
  const canOpenPin = activeTool === null || activeTool === "comment";
  return (
    <>
      {preview && (
        <Suspense fallback={null}>
          <SurfaceTargetRing
            position={preview.position}
            normal={preview.normal}
            highlighted
          />
        </Suspense>
      )}
      {selection?.kind === "surface" && (
        <MobilePointMarker position={selection.hit.position} />
      )}
      {pins.map((pin) => (
        <MobilePointMarker
          key={pin.id}
          commentId={pin.id}
          buttonId={`desktop-comment-pin-${pin.id}`}
          position={pin.position}
          text={pin.text}
          selected={selection?.kind === "comment" && selection.id === pin.id}
          workflowStatus={pin.status}
          onOpen={
            canOpenPin
              ? () => selectDesktopComment({ kind: "comment", id: pin.id })
              : undefined
          }
        />
      ))}
    </>
  );
}
