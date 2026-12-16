"use client";
import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useRef } from "react";
import { WebGLRenderer, type Object3D } from "three";
import { createWebGlSelectionOutline } from "./create-webgl-selection-outline";
import { useOptionalRenderPipeline } from "./render-pipeline-provider";

import {
  SELECTION_OUTLINE_MASK_LAYER,
  SELECTION_OUTLINE_OCCLUDER_LAYER,
} from "./selection-outline-constants";

export function MeshSelectionOutline({
  target,
  color,
}: {
  target: Object3D;
  color: string;
}) {
  const scene = useThree((state) => state.scene);
  const renderer = useThree((state) => state.gl);
  const invalidate = useThree((state) => state.invalidate);
  const pipeline = useOptionalRenderPipeline();
  const enableSelectionOutline = pipeline?.enableSelectionOutline;
  const setSelectionOutlineColor = pipeline?.setSelectionOutlineColor;
  const webGl = useRef<ReturnType<typeof createWebGlSelectionOutline> | null>(
    null,
  );

  useEffect(() => {
    const marked: Object3D[] = [];
    target.traverse((object) => {
      if (
        !object.layers.isEnabled(SELECTION_OUTLINE_OCCLUDER_LAYER) ||
        object.layers.isEnabled(SELECTION_OUTLINE_MASK_LAYER)
      )
        return;
      marked.push(object);
      object.layers.enable(SELECTION_OUTLINE_MASK_LAYER);
    });
    if (!marked.length) return;

    const webGpuCleanup = enableSelectionOutline?.();
    const pass =
      renderer instanceof WebGLRenderer
        ? createWebGlSelectionOutline(renderer, scene)
        : null;
    webGl.current = pass;
    invalidate();
    return () => {
      webGl.current = null;
      pass?.dispose();
      webGpuCleanup?.();
      for (const mesh of marked)
        mesh.layers.disable(SELECTION_OUTLINE_MASK_LAYER);
      invalidate();
    };
  }, [enableSelectionOutline, invalidate, renderer, scene, target]);

  useEffect(() => {
    webGl.current?.setColor(color);
    setSelectionOutlineColor?.(color);
    invalidate();
  }, [color, setSelectionOutlineColor, invalidate, target, renderer, scene]);

  // Use the current camera after orbit/projection updates, before R3F's draw.
  useFrame(({ camera }) => webGl.current?.drawMask(camera));
  return null;
}
