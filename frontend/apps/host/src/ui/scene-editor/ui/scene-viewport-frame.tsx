"use client";
import { Slot } from "@camera-path/slots";

import { ViewportProvider } from "@camera-path/scene-runtime/viewport/viewport-provider";
import { FLOATING_UI_Z_INDEX_MIN } from "@camera-path/ui-kit";
import { useTheme } from "@camera-path/ui-kit/theme/theme-provider";
import { EditorWindow } from "./editor-window";
import { SceneInputSurface } from "./scene-input-surface";
import { SceneMessage } from "./scene-message";
import type { SceneViewportFrameProps } from "./scene-viewport-types";
const DARK_BACKGROUND = [12 / 255, 16 / 255, 23 / 255, 1] as const;
const LIGHT_BACKGROUND = [235 / 255, 233 / 255, 229 / 255, 1] as const;
export function SceneViewportFrame({
  available,
  previewing,
  renderScene,
  unavailableMessage = "This renderer is unavailable in this browser",
  editorRenderer,
  onScenePointerLeave,
}: SceneViewportFrameProps) {
  const dark = useTheme().theme === "dark";
  return (
    <div
      className="group/viewport relative h-full w-full"
      onPointerLeave={onScenePointerLeave}
    >
      <ViewportProvider
        menuDisabled={previewing}
        desktopMarkers={available === true}
      >
        {editorRenderer && (
          <EditorWindow
            requestedRenderer={editorRenderer}
            unavailable={available === false ? unavailableMessage : undefined}
          />
        )}
        {available && (
          <SceneInputSurface inert={previewing}>
            {renderScene({
              background: dark ? DARK_BACKGROUND : LIGHT_BACKGROUND,
              dark,
            })}
          </SceneInputSurface>
        )}
        {available === false && <SceneMessage message={unavailableMessage} />}
        {available && (
          <div className="absolute left-3 top-3 group-has-[[data-scene-annotation]]/viewport:invisible">
            <Slot name="project.hints" />
          </div>
        )}
        {available && (
          <div
            role="group"
            aria-label="Scene controls"
            inert={previewing}
            className="absolute right-3 top-3 flex items-center gap-2 max-md:flex-col group-has-[[data-scene-annotation]]/viewport:invisible"
            style={{ zIndex: FLOATING_UI_Z_INDEX_MIN }}
          >
            <Slot name="project.toolbar" />
          </div>
        )}
        {available && <Slot name="project.sceneOverlay" />}
      </ViewportProvider>
    </div>
  );
}
