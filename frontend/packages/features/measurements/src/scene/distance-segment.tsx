"use client";

import {
  RENDER_PIPELINE_DECORATION_LAYER,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import type { Vec3 } from "@camera-path/types/project";
import { useThree } from "@react-three/fiber";
import { useEffect } from "react";
import {
  BufferGeometry,
  Float32BufferAttribute,
  LineBasicMaterial,
  LineSegments,
} from "three";

interface DistanceSegmentProps {
  start: Vec3;
  end: Vec3;
  tint: string;
}

export function DistanceSegment({ start, end, tint }: DistanceSegmentProps) {
  const scene = useThree((state) => state.scene);
  const invalidate = useThree((state) => state.invalidate);
  const hasDecorationPass = useOptionalRenderPipeline() !== null;

  useEffect(() => {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute([...start, ...end], 3),
    );
    const material = new LineBasicMaterial({
      color: tint,
      // The decoration pass needs line depth to composite against opaque
      // meshes. WebGL has no separate pass; don't write its shared depth.
      depthWrite: hasDecorationPass,
      toneMapped: false,
      transparent: true,
    });
    const line = new LineSegments(geometry, material);
    line.name = "distance-measurement";
    line.layers.set(RENDER_PIPELINE_DECORATION_LAYER);
    line.raycast = () => undefined;
    scene.add(line);
    invalidate();

    return () => {
      scene.remove(line);
      geometry.dispose();
      material.dispose();
      invalidate();
    };
  }, [start, end, tint, scene, invalidate, hasDecorationPass]);

  return null;
}
