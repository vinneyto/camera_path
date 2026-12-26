"use client";
import { useEffect, useEffectEvent, useLayoutEffect } from "react";
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import type { CloudSceneObjectProps } from "./cloud-scene-object";
import { transformSceneObjectBounds } from "./transform-scene-object-bounds";

export type MeshSceneObjectProps = CloudSceneObjectProps & {
  meshBoundsBeforeFrame?: boolean;
};

type BoundsProps = Pick<
  MeshSceneObjectProps,
  | "worldMatrix"
  | "effectiveVisible"
  | "boundsSource"
  | "meshBoundsBeforeFrame"
  | "onReady"
> & { id: string };

export function useReportMeshBounds(
  bounds: SceneSurfaceBounds | null,
  {
    id,
    worldMatrix,
    effectiveVisible,
    boundsSource,
    meshBoundsBeforeFrame,
    onReady,
  }: BoundsProps,
) {
  const notifyBounds = useEffectEvent(() => {
    if (bounds)
      onReady?.({ bounds: transformSceneObjectBounds(bounds, worldMatrix) });
  });
  // The comparison has already committed new mesh poses and a presentation
  // stamp by the next draw. Fit shadows to those poses before that draw,
  // rather than falling back to an empty (or previous side's) fit for a frame.
  useLayoutEffect(() => {
    if (meshBoundsBeforeFrame) notifyBounds();
  }, [
    bounds,
    worldMatrix,
    effectiveVisible,
    id,
    boundsSource,
    meshBoundsBeforeFrame,
  ]);
  useEffect(() => {
    if (!meshBoundsBeforeFrame) notifyBounds();
  }, [
    bounds,
    worldMatrix,
    effectiveVisible,
    id,
    boundsSource,
    meshBoundsBeforeFrame,
  ]);
}
