"use client";

import { useCommentPins } from "@camera-path/api/resources/use-comment-pins";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useMobilePoint } from "@camera-path/scene-runtime/viewport/mobile-point-provider";
import { useMobileScene } from "@camera-path/scene-runtime/viewport/use-mobile-scene";
import { useCameraState, useEditorTool } from "@camera-path/store";
import { MobilePointMarker } from "./mobile-point-marker";
import { useMobilePointGesture } from "./use-mobile-point-gesture";

export function MobilePointsScene() {
  const state = useMobilePoint();
  const mobile = useMobileScene();
  const { canEdit } = useAuth();
  const orbit = useCameraState().cameraMode === "orbit";
  const { activeTool } = useEditorTool();
  const show = mobile && orbit && state !== null;
  const query = useCommentPins(show);
  useMobilePointGesture(
    show &&
      canEdit &&
      state?.placing === true &&
      activeTool === null &&
      !state.selection,
    (point) => state?.setSelection(point),
  );
  if (!show) return null;
  const selection = state.selection;
  const pins = query.data?.status === 200 ? query.data.data : [];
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
          onOpen={() =>
            state.setSelection({
              kind: "comment",
              id: pin.id,
              position: pin.position,
            })
          }
        />
      ))}
    </>
  );
}
