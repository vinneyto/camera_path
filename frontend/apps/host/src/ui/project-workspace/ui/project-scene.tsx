"use client";
import type { Ref } from "react";
import { FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { TrajectoryPanelSlot } from "@host/ui/project-workspace/ui/trajectory-panel-slot";
import { SceneViewportContainer } from "./scene-viewport-container";
import { useSceneReview } from "@camera-path/store/use-scene-review";
export function ProjectScene({
  rendererBackend,
  bottomOverlayRef,
  bottomOverlayHeight,
}: {
  rendererBackend: "webgl" | "webgpu";
  bottomOverlayRef: Ref<HTMLDivElement>;
  bottomOverlayHeight: number;
}) {
  const review = useSceneReview();
  return (
    <div
      data-project-scene
      className="group/project-scene relative min-h-0 flex-1"
    >
      <SceneViewportContainer
        rendererBackend={rendererBackend}
        bottomOverlayHeight={bottomOverlayHeight}
      />
      <div
        ref={bottomOverlayRef}
        data-project-timeline
        inert={!!review}
        // Keep the timeline measured so drawing does not reframe the camera.
        className="absolute bottom-[calc(var(--mobile-trajectory-sheet-inset,0px)+var(--spacing)*3)] left-3 right-3 group-has-[[data-scene-annotation]]/project-scene:invisible"
        style={{ zIndex: FLOATING_PANEL_Z_INDEX }}
      >
        <TrajectoryPanelSlot />
      </div>
    </div>
  );
}
