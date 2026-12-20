"use client";
import type { Ref } from "react";
import { FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { useCommentScenePreview } from "@camera-path/store";
import { TrajectoryPanelSlot } from "@host/ui/project-workspace/ui/trajectory-panel-slot";
import { SceneViewportContainer } from "./scene-viewport-container";
export function ProjectScene({
  rendererBackend,
  bottomOverlayRef,
  bottomOverlayHeight,
}: {
  rendererBackend: "webgl" | "webgpu";
  bottomOverlayRef: Ref<HTMLDivElement>;
  bottomOverlayHeight: number;
}) {
  const previewing = Boolean(useCommentScenePreview());
  return (
    <div className="group/project-scene relative min-h-0 flex-1">
      <SceneViewportContainer
        rendererBackend={rendererBackend}
        bottomOverlayHeight={bottomOverlayHeight}
        previewing={previewing}
      />
      <div
        ref={bottomOverlayRef}
        inert={previewing}
        // Keep the timeline measured so drawing does not reframe the camera.
        className="absolute bottom-3 left-3 right-3 group-has-[[data-scene-annotation]]/project-scene:invisible"
        style={{ zIndex: FLOATING_PANEL_Z_INDEX }}
      >
        <TrajectoryPanelSlot />
      </div>
    </div>
  );
}
