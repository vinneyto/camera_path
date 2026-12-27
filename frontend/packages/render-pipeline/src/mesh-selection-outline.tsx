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
  includes,
  color,
}: {
  target: Object3D;
  includes?: (object: Object3D) => boolean;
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
  const refresh = useRef<(() => void) | null>(null);

  useEffect(() => {
    const marked = new Set<Object3D>();
    function updateMask() {
      const current = new Set<Object3D>();
      target.traverseVisible((object) => {
        if (
          !object.layers.isEnabled(SELECTION_OUTLINE_OCCLUDER_LAYER) ||
          (includes && !includes(object))
        )
          return;
        if (
          marked.has(object) ||
          !object.layers.isEnabled(SELECTION_OUTLINE_MASK_LAYER)
        ) {
          current.add(object);
          object.layers.enable(SELECTION_OUTLINE_MASK_LAYER);
        }
      });
      for (const mesh of marked)
        if (!current.has(mesh))
          mesh.layers.disable(SELECTION_OUTLINE_MASK_LAYER);
      marked.clear();
      for (const object of current) marked.add(object);
    }
    updateMask();
    if (!includes && !marked.size) return;
    // A logical group can gain independently loaded surfaces without remounting.
    refresh.current = includes ? updateMask : null;

    const webGpuCleanup = enableSelectionOutline?.();
    const pass =
      renderer instanceof WebGLRenderer
        ? createWebGlSelectionOutline(renderer, scene)
        : null;
    webGl.current = pass;
    invalidate();
    return () => {
      webGl.current = null;
      refresh.current = null;
      pass?.dispose();
      webGpuCleanup?.();
      for (const mesh of marked)
        mesh.layers.disable(SELECTION_OUTLINE_MASK_LAYER);
      invalidate();
    };
  }, [enableSelectionOutline, includes, invalidate, renderer, scene, target]);

  useEffect(() => {
    webGl.current?.setColor(color);
    setSelectionOutlineColor?.(color);
    invalidate();
  }, [
    color,
    includes,
    setSelectionOutlineColor,
    invalidate,
    target,
    renderer,
    scene,
  ]);

  // Use the current camera after orbit/projection updates, before R3F's draw.
  useFrame(({ camera }) => {
    refresh.current?.();
    webGl.current?.drawMask(camera);
  });
  return null;
}
