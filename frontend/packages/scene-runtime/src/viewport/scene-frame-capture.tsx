"use client";

import {
  observeWebGpuDeviceLoss,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import type { CommentSceneView } from "@camera-path/types/api";
import { addAfterEffect, useFrame, useThree } from "@react-three/fiber";
import { useEffectEvent, useLayoutEffect, useRef } from "react";
import { copySceneFrame } from "./copy-scene-frame";
import { isUsableSceneView } from "./is-usable-scene-view";
import { readSceneFrameMetadata } from "./read-scene-frame-metadata";
import { useViewportServices } from "./viewport-provider";
import type { ScenePresentation } from "@camera-path/store/editor-store";

export function SceneFrameCapture({
  after,
  onReviewFrame,
}: {
  after?: ScenePresentation;
  onReviewFrame?: (after: ScenePresentation) => void;
} = {}) {
  const { frameCapture } = useViewportServices();
  const get = useThree((state) => state.get);
  const gl = useThree((state) => state.gl);
  const pipeline = useOptionalRenderPipeline();
  const registerAfterRender = pipeline?.registerAfterRender;
  const webGpuRenderer = pipeline?.renderer;
  const rendered = useRef(false);
  const reviewFrame = useRef<ScenePresentation | undefined>(undefined);
  const reportReviewFrame = useEffectEvent((stamp: ScenePresentation) =>
    onReviewFrame?.(stamp),
  );
  useFrame(() => {
    // The global fiber callback also runs for other roots. Only consume a
    // WebGL request when this root actually ran its frame callbacks.
    if (!registerAfterRender) rendered.current = true;
    reviewFrame.current = after;
  });
  useLayoutEffect(() => {
    const canvas = gl.domElement;
    const lossError = "The scene graphics context was lost.";
    const disconnect = frameCapture.connect(
      () => get().invalidate(),
      () => {
        if (get().gl !== gl) return "The scene renderer changed.";
        if (!webGpuRenderer && gl.getContext().isContextLost())
          return lossError;
      },
    );
    const loseContext = () => frameCapture.fail(lossError);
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
      const stamp = reviewFrame.current;
      reviewFrame.current = undefined;
      const current = get();
      if (current.gl !== gl) return;
      frameCapture.checkRenderer();
      if (frameCapture.error) return;
      let view: CommentSceneView | undefined;
      try {
        const source = readSceneFrameMetadata(canvas, current.camera);
        if (isUsableSceneView(source)) view = source;
      } catch {
        // A renderer can present before its viewport/lens is usable.
      }
      if (stamp) {
        // A late virtual frame is never available to ordinary capture.
        if (view) reportReviewFrame(stamp);
        return;
      }
      frameCapture.recordView(view);
      frameCapture.accept(() => {
        if (!view) throw new Error("The presented scene frame is not usable.");
        return copySceneFrame(canvas, view);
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
      rendered.current = false;
      stopObserving?.();
      canvas.removeEventListener("webglcontextlost", loseContext);
      canvas.removeEventListener("webglcontextrestored", restoreContext);
      unregister();
      disconnect();
    };
  }, [frameCapture, get, gl, registerAfterRender, webGpuRenderer]);
  return null;
}
