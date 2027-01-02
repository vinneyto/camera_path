"use client";
import { Slot } from "@camera-path/slots";

import { ViewportProvider } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { FLOATING_UI_Z_INDEX_MIN } from "@camera-path/ui-kit";
import { useTheme } from "@camera-path/ui-kit/theme/theme-provider";
import { EditorWindow } from "./editor-window";
import { SceneInputSurface } from "./scene-input-surface";
import { TouchCameraSceneSurface } from "./touch-camera-scene-surface";
import { SceneMessage } from "./scene-message";
import type { SceneViewportFrameProps } from "./scene-viewport-types";
import { useSceneReview } from "@camera-path/store/use-scene-review";
import { useSceneReviewNotice } from "@camera-path/store/use-scene-review-notice";
import { useSceneReviewAvailable } from "@camera-path/store/use-scene-review-available";
import { SceneReviewControls } from "./scene-review-controls";
const DARK_BACKGROUND = [12 / 255, 16 / 255, 23 / 255, 1] as const;
const LIGHT_BACKGROUND = [235 / 255, 233 / 255, 229 / 255, 1] as const;
export function SceneViewportFrame({
  available,
  renderScene,
  recording,
  invertTouchCameraScroll,
  invertWheelCameraScroll,
  unavailableMessage = "This renderer is unavailable in this browser",
  editorRenderer,
  onScenePointerLeave,
}: SceneViewportFrameProps) {
  const InputSurface =
    invertTouchCameraScroll === undefined
      ? SceneInputSurface
      : TouchCameraSceneSurface;
  const dark = useTheme().theme === "dark";
  const review = useSceneReview();
  const notice = useSceneReviewNotice();
  const canCompare = useSceneReviewAvailable();
  return (
    <div
      className="group/viewport relative h-full w-full [container-type:size]"
      onPointerLeave={onScenePointerLeave}
    >
      <ViewportProvider>
        {editorRenderer && (
          <EditorWindow
            requestedRenderer={editorRenderer}
            unavailable={available === false ? unavailableMessage : undefined}
          />
        )}
        {available && (
          <InputSurface
            recording={recording}
            inverted={invertTouchCameraScroll}
            wheelInverted={invertWheelCameraScroll}
          >
            {renderScene({
              background: dark ? DARK_BACKGROUND : LIGHT_BACKGROUND,
              dark,
            })}
          </InputSurface>
        )}
        {available === false && <SceneMessage message={unavailableMessage} />}
        {available && !review && (
          <div className="absolute left-3 top-3 group-has-[[data-scene-annotation]]/viewport:invisible">
            <Slot name="project.hints" />
          </div>
        )}
        {available && (
          <div
            role="group"
            inert={!!review}
            aria-label="Scene controls"
            className="absolute right-3 top-3 flex items-center gap-2 max-md:flex-col inert:invisible group-has-[[data-scene-annotation]]/viewport:invisible"
            style={{ zIndex: FLOATING_UI_Z_INDEX_MIN }}
          >
            <Slot name="project.toolbar" />
          </div>
        )}
        {(canCompare || review || notice) && (
          <SceneReviewControls review={review} />
        )}
        {available && <Slot name="project.sceneOverlay" />}
      </ViewportProvider>
    </div>
  );
}
