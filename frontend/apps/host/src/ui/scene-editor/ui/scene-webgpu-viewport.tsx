"use client";
import { RenderPipelineCanvas } from "@camera-path/render-pipeline";
import { ACESFilmicToneMapping } from "three";
import { DEFAULT_EDITOR_CAMERA_PROPS } from "../default-editor-camera";
import { SceneContents } from "./scene-contents";
import { SceneViewportFrame } from "./scene-viewport-frame";
import type { SceneViewportProps } from "./scene-viewport-types";
import { useWebGpuAvailability } from "./use-webgpu-availability";
export function SceneWebGpuViewport(props: SceneViewportProps) {
  const available = useWebGpuAvailability();
  return (
    <SceneViewportFrame
      available={available}
      editorRenderer="webgpu"
      onScenePointerLeave={props.onScenePointerLeave}
      recording={props.recording}
      invertTouchCameraScroll={props.invertTouchCameraScroll}
      invertWheelCameraScroll={props.invertWheelCameraScroll}
      unavailableMessage="WebGPU is unavailable in this browser"
      renderScene={(context) => (
        <RenderPipelineCanvas
          camera={DEFAULT_EDITOR_CAMERA_PROPS}
          dpr={[1, 2]}
          sceneToneMapping={ACESFilmicToneMapping}
          shadows
          style={{
            backgroundColor: `rgb(${context.background
              .slice(0, 3)
              .map((c) => Math.round(c * 255))
              .join(" ")})`,
          }}
        >
          <SceneContents
            background={context.background}
            dark={context.dark}
            bottomInset={props.bottomOverlayHeight}
            depthSupported={true}
          />
        </RenderPipelineCanvas>
      )}
    />
  );
}
