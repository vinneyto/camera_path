"use client";

import { useOptionalRenderPipeline } from "@camera-path/render-pipeline";
import { addAfterEffect, useFrame, useThree } from "@react-three/fiber";
import { useLayoutEffect, useRef } from "react";
import { copySceneFrame } from "./copy-scene-frame";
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
    function capture() {
      frameCapture.accept(() => {
        const { gl, camera } = get();
        if (!registerAfterRender && gl.getContext().isContextLost()) {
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
      unregister();
      disconnect();
    };
  }, [frameCapture, get, registerAfterRender]);
  return null;
}
