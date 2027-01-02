"use client";
import { Canvas } from "@react-three/fiber";
import { createRenderPipelineEvents } from "@camera-path/render-pipeline";
import { DEFAULT_EDITOR_CAMERA_PROPS } from "../default-editor-camera";
import { configureWebGlViewport } from "./configure-webgl-viewport";
import { SceneContents } from "./scene-contents";
import { SceneViewportFrame } from "./scene-viewport-frame";
import type { SceneViewportProps } from "./scene-viewport-types";

export function SceneViewport(props: SceneViewportProps) {
  const available = true;
  return (
    <SceneViewportFrame
      available={available}
      editorRenderer="webgl"
      onScenePointerLeave={props.onScenePointerLeave}
      recording={props.recording}
      invertTouchCameraScroll={props.invertTouchCameraScroll}
      invertWheelCameraScroll={props.invertWheelCameraScroll}
      unavailableMessage="This renderer is unavailable in this browser"
      renderScene={(context) => (
        <Canvas
          events={createRenderPipelineEvents}
          onCreated={configureWebGlViewport}
          camera={DEFAULT_EDITOR_CAMERA_PROPS}
          dpr={[1, 2]}
          // Read the displayed framebuffer on comment camera activation,
          // without submitting another draw just for the screenshot.
          gl={{ antialias: false, preserveDrawingBuffer: true }}
          shadows="percentage"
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
            depthSupported={false}
          />
        </Canvas>
      )}
    />
  );
}
