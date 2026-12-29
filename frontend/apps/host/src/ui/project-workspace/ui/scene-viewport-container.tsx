"use client";
import { useEditorActions } from "@camera-path/actions";
import { SceneViewport, SceneWebGpuViewport } from "@host/ui/scene-editor";
export function SceneViewportContainer({
  bottomOverlayHeight,
  rendererBackend,
  recording,
}: {
  bottomOverlayHeight: number;
  rendererBackend: "webgl" | "webgpu";
  recording?: boolean;
}) {
  const actions = useEditorActions();
  const Viewport =
    rendererBackend === "webgpu" ? SceneWebGpuViewport : SceneViewport;
  return (
    <Viewport
      bottomOverlayHeight={bottomOverlayHeight}
      recording={recording}
      onScenePointerLeave={() => actions.hoverObject({ id: null })}
    />
  );
}
