"use client";
import { useEditorActions } from "@camera-path/actions";
import { useUserSettings } from "@camera-path/store";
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
  const { invertTouchCameraScroll } = useUserSettings();
  const Viewport =
    rendererBackend === "webgpu" ? SceneWebGpuViewport : SceneViewport;
  return (
    <Viewport
      bottomOverlayHeight={bottomOverlayHeight}
      recording={recording}
      invertTouchCameraScroll={invertTouchCameraScroll ?? false}
      onScenePointerLeave={() => actions.hoverObject({ id: null })}
    />
  );
}
