"use client";

import { RENDER_PIPELINE_DECORATION_LAYER } from "@camera-path/render-pipeline";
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

  useEffect(() => {
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute([...start, ...end], 3),
    );
    const material = new LineBasicMaterial({
      color: tint,
      depthWrite: false,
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
  }, [start, end, tint, scene, invalidate]);

  return null;
}
