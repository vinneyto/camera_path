"use client";

import { useOptionalRenderPipeline } from "@camera-path/render-pipeline";
import { addAfterEffect, useFrame, useThree } from "@react-three/fiber";
import { useLayoutEffect, useRef } from "react";
import { copySceneFrame } from "./copy-scene-frame";
import { isUsableSceneView } from "./is-usable-scene-view";
import { readSceneFrameMetadata } from "./read-scene-frame-metadata";
import { useViewportServices } from "./viewport-provider";

export function SceneFrameCapture() {
  const { frameCapture } = useViewportServices();
  const get = useThree((state) => state.get);
  const registerAfterRender = useOptionalRenderPipeline()?.registerAfterRender;
  const rendered = useRef(false);
  useFrame(() => {
    // The global fiber callback also runs for other roots. Only consume a
    // WebGL request when this root actually ran its frame callbacks.
    if (!registerAfterRender) rendered.current = true;
  });
  useLayoutEffect(() => {
    const disconnect = frameCapture.connect(() => get().invalidate());
    const canvas = get().gl.domElement;
    const clearView = () => frameCapture.recordView(undefined);
    canvas.addEventListener("webglcontextlost", clearView);
    function capture() {
      const { gl, camera } = get();
      const lost = !registerAfterRender && gl.getContext().isContextLost();
      try {
        const view = lost
          ? undefined
          : readSceneFrameMetadata(gl.domElement, camera);
        frameCapture.recordView(
          view && isUsableSceneView(view) ? view : undefined,
        );
      } catch {
        frameCapture.recordView(undefined);
      }
      frameCapture.accept(() => {
        if (lost) {
          throw new Error("The scene graphics context was lost.");
        }
        return copySceneFrame(gl.domElement, camera);
      });
    }
    const unregister = registerAfterRender
      ? registerAfterRender(capture)
      : addAfterEffect(() => {
          if (!rendered.current) return;
          rendered.current = false;
          capture();
        });
    return () => {
      canvas.removeEventListener("webglcontextlost", clearView);
      unregister();
      disconnect();
    };
  }, [frameCapture, get, registerAfterRender]);
  return null;
}
