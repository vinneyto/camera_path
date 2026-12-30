"use client";

import {
  createDepthTestedDecorationMaterials,
  RENDER_PIPELINE_AREA_MEASUREMENT_LAYER,
  RENDER_PIPELINE_DECORATION_LAYER,
  useOptionalRenderPipeline,
} from "@camera-path/render-pipeline";
import type { AreaMeasurement } from "@camera-path/types/api";
import { viewportTimelineVisibilityDependents } from "@camera-path/scene-runtime/viewport/with-viewport-timeline-visibility-dependents";
import { useThree } from "@react-three/fiber";
import { useEffect } from "react";
import {
  BufferGeometry,
  Float32BufferAttribute,
  LineSegments,
  Mesh,
} from "three";

type AreaSurfaceProps = Pick<AreaMeasurement, "vertices" | "triangles"> & {
  tint: string;
  timelineTargetId?: string;
};

export function AreaSurface({
  vertices,
  triangles,
  tint,
  timelineTargetId,
}: AreaSurfaceProps) {
  const scene = useThree((state) => state.scene);
  const invalidate = useThree((state) => state.invalidate);
  const pipeline = useOptionalRenderPipeline();
  const getOpaqueViewDepth = pipeline?.getOpaqueViewDepth;
  const enableAreaMeasurements = pipeline?.enableAreaMeasurements;
  const layer = pipeline
    ? RENDER_PIPELINE_AREA_MEASUREMENT_LAYER
    : RENDER_PIPELINE_DECORATION_LAYER;
  useEffect(() => enableAreaMeasurements?.(), [enableAreaMeasurements]);

  useEffect(() => {
    const origin = vertices[0];
    if (!origin) return;
    const [ox, oy, oz] = origin;
    // Subtract in JS before converting to float32 so a distant ring keeps its
    // small edges. The object transform puts both buffers back in world space.
    const positions = vertices.flatMap(([x, y, z]) => [x - ox, y - oy, z - oz]);
    const fillGeometry = new BufferGeometry();
    fillGeometry.setAttribute(
      "position",
      new Float32BufferAttribute(positions, 3),
    );
    fillGeometry.setIndex(triangles.flat());
    const outlineGeometry = new BufferGeometry();
    outlineGeometry.setAttribute(
      "position",
      new Float32BufferAttribute(positions, 3),
    );
    outlineGeometry.setIndex(
      vertices.flatMap((_, i) => [i, (i + 1) % vertices.length]),
    );

    const materials = createDepthTestedDecorationMaterials(
      { color: tint, fillOpacity: 0.24, outlineOpacity: 0.82 },
      getOpaqueViewDepth,
    );
    const fill = new Mesh(fillGeometry, materials.fill);
    fill.name = "area-measurement-fill";
    const outline = new LineSegments(outlineGeometry, materials.outline);
    outline.name = "area-measurement-outline";
    outline.renderOrder = 1;

    for (const object of [fill, outline]) {
      object.position.set(...origin);
      object.layers.set(layer);
      object.raycast = () => undefined;
      if (timelineTargetId)
        viewportTimelineVisibilityDependents.set(object, {
          id: timelineTargetId,
          authoredVisible: true,
          opacityMaterial: object.material,
        });
    }
    scene.add(fill, outline);
    invalidate();

    return () => {
      scene.remove(fill, outline);
      viewportTimelineVisibilityDependents.delete(fill);
      viewportTimelineVisibilityDependents.delete(outline);
      fillGeometry.dispose();
      outlineGeometry.dispose();
      materials.fill.dispose();
      materials.outline.dispose();
      invalidate();
    };
  }, [
    getOpaqueViewDepth,
    invalidate,
    layer,
    scene,
    tint,
    timelineTargetId,
    triangles,
    vertices,
  ]);

  return null;
}
