"use client";

import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import type { SceneObject } from "@camera-path/types/api";
import type { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import { useMemo, useState } from "react";
import type { ExplodedGroupPose } from "./exploded-group-handle";
import { explodedGroupOffsets } from "./exploded-group-offsets";
import { resolveExplodedGroup } from "./resolve-exploded-group";

export function useExplodedGroup(
  objects: readonly SceneObject[],
  scope: ReturnType<typeof createSceneGroupScope> | null,
  bounds: Readonly<Record<string, SceneSurfaceBounds>>,
  enabled: boolean,
) {
  const path = scope?.activeGroupId ? scope.path : null;
  const [inspection, setInspection] = useState<{
    path: readonly string[] | null;
    generation: number;
    pose: ExplodedGroupPose | null;
  }>({ path, generation: 0, pose: null });
  // Reset on every scope transition, including a round trip into a nested group.
  if (inspection.path !== path)
    setInspection({ path, generation: inspection.generation + 1, pose: null });
  // Pointer moves must not rewalk the assembled hierarchy and bounds.
  const layout = useMemo(
    () =>
      enabled && scope ? resolveExplodedGroup(objects, scope, bounds) : null,
    [enabled, scope, objects, bounds],
  );
  const pose = layout && inspection.path === path ? inspection.pose : null;
  const center = pose?.dragging ? pose.center : layout?.center;
  const distance = pose?.offset.length() ?? 0;
  return {
    generation: inspection.generation,
    center,
    offset: pose?.offset ?? null,
    inspecting: Boolean(pose?.dragging || distance),
    offsets:
      layout && center && distance
        ? explodedGroupOffsets(layout, center, distance)
        : undefined,
    setPose: (next: ExplodedGroupPose | null) =>
      setInspection((current) =>
        current.generation === inspection.generation
          ? { ...current, pose: next }
          : current,
      ),
  };
}
