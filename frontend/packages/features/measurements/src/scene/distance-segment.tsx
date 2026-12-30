"use client";

import {
  RENDER_PIPELINE_DECORATION_LAYER,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import { createScreenSpacePixelLine } from "@camera-path/scene-runtime/three";
import type { Vec3 } from "@camera-path/types/project";
import { viewportTimelineVisibilityDependents } from "@camera-path/scene-runtime/viewport/with-viewport-timeline-visibility-dependents";
import { useThree } from "@react-three/fiber";
import { useEffect } from "react";

interface DistanceSegmentProps {
  start: Vec3;
  end: Vec3;
  tint: string;
  timelineTargetId?: string;
}

export function DistanceSegment({
  start,
  end,
  tint,
  timelineTargetId,
}: DistanceSegmentProps) {
  const scene = useThree((state) => state.scene);
  const renderer = useThree((state) => state.gl);
  const invalidate = useThree((state) => state.invalidate);
  const getOpaqueViewDepth = useOptionalRenderPipeline()?.getOpaqueViewDepth;

  useEffect(() => {
    const coplanarWithGrid = start[1] === 0 && end[1] === 0;
    const line = createScreenSpacePixelLine(
      renderer,
      [...start, ...end],
      {
        color: tint,
        depthTest: true,
        // The decoration pass needs line depth to composite against opaque
        // meshes. WebGL has no separate pass; don't write its shared depth.
        depthWrite: getOpaqueViewDepth !== undefined,
        linewidth: 3,
        transparent: true,
      },
      coplanarWithGrid ? getOpaqueViewDepth : undefined,
    );
    line.name = "distance-measurement";
    line.layers.set(RENDER_PIPELINE_DECORATION_LAYER);
    if (getOpaqueViewDepth && coplanarWithGrid) {
      // Paint a coplanar stroke before the translucent reference grid (-2).
      // Otherwise the grid's depth clips half the screen-expanded stroke.
      // The material still clips against actual opaque geometry per fragment.
      line.renderOrder = -3;
    }
    line.raycast = () => undefined;
    if (timelineTargetId)
      viewportTimelineVisibilityDependents.set(line, {
        id: timelineTargetId,
        authoredVisible: true,
        opacityMaterial: line.material,
      });
    scene.add(line);
    invalidate();

    return () => {
      scene.remove(line);
      viewportTimelineVisibilityDependents.delete(line);
      line.geometry.dispose();
      line.material.dispose();
      invalidate();
    };
  }, [
    start,
    end,
    tint,
    timelineTargetId,
    scene,
    renderer,
    invalidate,
    getOpaqueViewDepth,
  ]);

  return null;
}
