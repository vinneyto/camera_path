"use client";

import { useOptionalRenderPipeline } from "@camera-path/render-pipeline";
import { addAfterEffect, useFrame, useThree } from "@react-three/fiber";
import { useEffectEvent, useLayoutEffect, useRef } from "react";
import { copySceneFrame } from "./copy-scene-frame";
import { isUsableSceneView } from "./is-usable-scene-view";
import { readSceneFrameMetadata } from "./read-scene-frame-metadata";
import { useViewportServices } from "./viewport-provider";
import type { SceneReviewAfter } from "@camera-path/store/editor-store";

export function SceneFrameCapture({
  after,
  onReviewFrame,
}: {
  after?: SceneReviewAfter;
  onReviewFrame?: (after: SceneReviewAfter) => void;
} = {}) {
  const { frameCapture } = useViewportServices();
  const get = useThree((state) => state.get);
  const registerAfterRender = useOptionalRenderPipeline()?.registerAfterRender;
  const rendered = useRef(false);
  const reviewFrame = useRef<SceneReviewAfter | undefined>(undefined);
  const reportReviewFrame = useEffectEvent((stamp: SceneReviewAfter) =>
    onReviewFrame?.(stamp),
  );
  useFrame(() => {
    // The global fiber callback also runs for other roots. Only consume a
    // WebGL request when this root actually ran its frame callbacks.
    if (!registerAfterRender) rendered.current = true;
    reviewFrame.current = after;
  });
  useLayoutEffect(() => {
    const disconnect = frameCapture.connect(() => get().invalidate());
    const canvas = get().gl.domElement;
    const clearView = () => frameCapture.recordView(undefined);
    canvas.addEventListener("webglcontextlost", clearView);
    function capture() {
      const { gl, camera } = get();
      const lost = !registerAfterRender && gl.getContext().isContextLost();
      const stamp = reviewFrame.current;
      reviewFrame.current = undefined;
      if (stamp) {
        // A late virtual frame must not feed the ordinary screenshot or view
        // owners, even after the HTML controls have already left review.
        if (
          !lost &&
          isUsableSceneView(readSceneFrameMetadata(gl.domElement, camera))
        )
          reportReviewFrame(stamp);
        return;
      }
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
