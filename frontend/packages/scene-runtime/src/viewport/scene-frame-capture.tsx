"use client";

import {
  observeWebGpuDeviceLoss,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import { addAfterEffect, useFrame, useThree } from "@react-three/fiber";
import { useLayoutEffect, useRef } from "react";
import { copySceneFrame } from "./copy-scene-frame";
import { isUsableSceneView } from "./is-usable-scene-view";
import { readSceneFrameMetadata } from "./read-scene-frame-metadata";
import { useViewportServices } from "./viewport-provider";

export function SceneFrameCapture() {
  const { frameCapture } = useViewportServices();
  const get = useThree((state) => state.get);
  const pipeline = useOptionalRenderPipeline();
  const registerAfterRender = pipeline?.registerAfterRender;
  const webGpuRenderer = pipeline?.renderer;
  const rendered = useRef(false);
  useFrame(() => {
    // The global fiber callback also runs for other roots. Only consume a
    // WebGL request when this root actually ran its frame callbacks.
    if (!registerAfterRender) rendered.current = true;
  });
  useLayoutEffect(() => {
    const disconnect = frameCapture.connect(() => get().invalidate());
    const canvas = get().gl.domElement;
    const loseContext = () =>
      frameCapture.fail("The scene graphics context was lost.");
    const restoreContext = () => frameCapture.restore();
    const stopObserving = webGpuRenderer
      ? observeWebGpuDeviceLoss(webGpuRenderer, () =>
          frameCapture.fail("The WebGPU device was lost."),
        )
      : undefined;
    if (!webGpuRenderer) {
      canvas.addEventListener("webglcontextlost", loseContext);
      canvas.addEventListener("webglcontextrestored", restoreContext);
    }
    function capture() {
      const { gl, camera } = get();
      if (!registerAfterRender && gl.getContext().isContextLost())
        loseContext();
      if (frameCapture.error) return;
      try {
        const view = readSceneFrameMetadata(gl.domElement, camera);
        frameCapture.recordView(
          view && isUsableSceneView(view) ? view : undefined,
        );
      } catch {
        frameCapture.recordView(undefined);
      }
      frameCapture.accept(() => {
        if (!frameCapture.readFrame())
          throw new Error("The presented scene frame is not usable.");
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
      stopObserving?.();
      canvas.removeEventListener("webglcontextlost", loseContext);
      canvas.removeEventListener("webglcontextrestored", restoreContext);
      unregister();
      disconnect();
    };
  }, [frameCapture, get, registerAfterRender, webGpuRenderer]);
  return null;
}
