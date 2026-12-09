"use client";

import { useEffect, useRef } from "react";
import type { ColorRepresentation, LineSegments } from "three";
import { positionView, screenUV } from "three/tsl";
import { LineBasicNodeMaterial } from "three/webgpu";
import { useOptionalRenderPipeline } from "./render-pipeline-provider";

export function useOpaqueDepthLines(
  color: ColorRepresentation,
  opacity: number,
) {
  const lines = useRef<LineSegments>(null);
  const getOpaqueViewDepth = useOptionalRenderPipeline()?.getOpaqueViewDepth;
  useEffect(() => {
    const object = lines.current;
    if (!object || !getOpaqueViewDepth) return;
    const fallback = object.material;
    const material = new LineBasicNodeMaterial({
      color,
      opacity,
      transparent: true,
      depthTest: true,
      depthWrite: false,
    });
    // The decoration pass has its own depth buffer. Test each line fragment
    // against opaque geometry even at pixels outside the depth-writing grid plane.
    material.maskNode = positionView.z
      .negate()
      .lessThanEqual(getOpaqueViewDepth(screenUV));
    object.material = material;
    return () => {
      object.material = fallback;
      material.dispose();
    };
  }, [color, getOpaqueViewDepth, opacity, lines]);

  return lines;
}
