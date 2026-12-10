"use client";

import { useEditorActions } from "@camera-path/actions";
import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import {
  useCameraState,
  useEditorTool,
  useMobilePointSelection,
} from "@camera-path/store";
import { MobilePointMarker } from "./mobile-point-marker";
import { useMobilePointGesture } from "./use-mobile-point-gesture";

export function MobilePointsScene() {
  const mobile = useMobileScene();
  const { canEdit } = useAuth();
  const orbit = useCameraState().cameraMode === "orbit";
  const { activeTool } = useEditorTool();
  const selection = useMobilePointSelection();
  const { selectMobilePoint } = useEditorActions();
  const show = mobile && orbit;
  const query = useCommentPins(show);
  useMobilePointGesture(
    show && canEdit && activeTool === "mobile-point" && !selection,
    selectMobilePoint,
  );
  if (!show) return null;
  const pins = query.data?.status === 200 ? query.data.data : [];
  const canOpenPin = activeTool === null || activeTool === "mobile-point";
  return (
    <>
      {selection?.kind === "surface" && (
        <MobilePointMarker position={selection.hit.position} />
      )}
      {pins.map((pin) => (
        <MobilePointMarker
          key={pin.id}
          position={pin.position}
          text={pin.text}
          onOpen={
            canOpenPin
              ? () => selectMobilePoint({ kind: "comment", id: pin.id })
              : undefined
          }
        />
      ))}
    </>
  );
}
