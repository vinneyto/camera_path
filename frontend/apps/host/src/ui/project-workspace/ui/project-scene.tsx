"use client";
import type { Ref } from "react";
import { useDisplayedTimeline } from "@camera-path/actions/use-displayed-timeline";
import { Slot } from "@camera-path/slots";
import { FLOATING_PANEL_Z_INDEX } from "@camera-path/ui-kit";
import { TrajectoryPanelSlot } from "@host/ui/project-workspace/ui/trajectory-panel-slot";
import { SceneViewportContainer } from "./scene-viewport-container";
import { useSceneReview } from "@camera-path/store/use-scene-review";
export function ProjectScene({
  rendererBackend,
  bottomOverlayRef,
  bottomOverlayHeight,
  recording,
}: {
  rendererBackend: "webgl" | "webgpu";
  bottomOverlayRef: Ref<HTMLDivElement>;
  bottomOverlayHeight: number;
  recording?: boolean;
}) {
  const review = useSceneReview();
  const { availability } = useDisplayedTimeline();
  const hasTimeline = availability === "present";
  return (
    <div
      data-project-scene
      className="group/project-scene relative min-h-0 flex-1"
    >
      <SceneViewportContainer
        rendererBackend={rendererBackend}
        bottomOverlayHeight={bottomOverlayHeight}
        recording={recording}
      />
      {availability !== "absent" && (
        <div
          ref={hasTimeline ? bottomOverlayRef : undefined}
          data-project-timeline={hasTimeline ? true : undefined}
          inert={!!review}
          // Keep the timeline measured so drawing does not reframe the camera.
          className="absolute bottom-[calc(var(--mobile-trajectory-sheet-inset,0px)+var(--spacing)*3)] left-3 right-3 group-has-[[data-scene-annotation]]/project-scene:invisible"
          style={{
            zIndex: FLOATING_PANEL_Z_INDEX,
            pointerEvents: hasTimeline ? undefined : "none",
          }}
        >
          {hasTimeline ? (
            <TrajectoryPanelSlot />
          ) : (
            <Slot name="timeline.controls" />
          )}
        </div>
      )}
    </div>
  );
}
