"use client";
import { useEditorActions } from "@camera-path/actions";
import { SceneViewport, SceneWebGpuViewport } from "@host/ui/scene-editor";
export function SceneViewportContainer({
  bottomOverlayHeight,
  rendererBackend,
  previewing,
}: {
  bottomOverlayHeight: number;
  rendererBackend: "webgl" | "webgpu";
  previewing: boolean;
}) {
  const actions = useEditorActions();
  const Viewport =
    rendererBackend === "webgpu" ? SceneWebGpuViewport : SceneViewport;
  return (
    <Viewport
      bottomOverlayHeight={bottomOverlayHeight}
      previewing={previewing}
      onScenePointerLeave={() => actions.hoverObject({ id: null })}
    />
  );
}
