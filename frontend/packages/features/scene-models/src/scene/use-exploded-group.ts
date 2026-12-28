"use client";

import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import type { SceneObject } from "@camera-path/types/api";
import type { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import { useMemo, useState } from "react";
import type { Vector3 } from "three";
import type { ExplodedGroupPose } from "./exploded-group-handle";
import { explodedGroupOffsets } from "./exploded-group-offsets";
import { resolveExplodedGroup } from "./resolve-exploded-group";

interface ExplodedGroupReference {
  center: Vector3;
  directCenters: ReadonlyMap<string, Vector3>;
}

export function useExplodedGroup(
  objects: readonly SceneObject[],
  scope: ReturnType<typeof createSceneGroupScope> | null,
  focusPath: readonly string[],
  bounds: Readonly<Record<string, SceneSurfaceBounds>>,
  enabled: boolean,
) {
  const path = focusPath.length ? focusPath : null;
  const [inspection, setInspection] = useState<{
    path: readonly string[] | null;
    generation: number;
    pose: ExplodedGroupPose | null;
    reference: ExplodedGroupReference | null;
  }>({ path, generation: 0, pose: null, reference: null });
  // Pointer moves must not rewalk the assembled hierarchy and bounds.
  const layout = useMemo(
    () =>
      enabled && scope ? resolveExplodedGroup(objects, scope, bounds) : null,
    [enabled, scope, objects, bounds],
  );
  const sameScope = inspection.path === path;
  const reference = sameScope ? inspection.reference : null;
  // Merge only first-seen references, without re-centring the group or
  // replacing a subgroup's reference when another descendant loads.
  const directCenters = useMemo(() => {
    if (!reference || !layout) return reference?.directCenters;
    const late = [...layout.directCenters].filter(
      ([id]) => !reference.directCenters.has(id),
    );
    return late.length
      ? new Map([...reference.directCenters, ...late])
      : reference.directCenters;
  }, [reference, layout]);
  if (!sameScope) {
    // Scope identity also detects a round trip into a nested group.
    setInspection({
      path,
      generation: inspection.generation + 1,
      pose: null,
      reference: null,
    });
  } else if (
    reference &&
    directCenters &&
    directCenters !== reference.directCenters
  ) {
    setInspection({
      ...inspection,
      reference: { ...reference, directCenters },
    });
  }
  // While authoring, no inspection is presented or rebased; the same
  // reference and pose are available when inspection resumes.
  const pose = layout && sameScope ? inspection.pose : null;
  const center = layout ? (reference?.center ?? layout.center) : null;
  const distance = pose?.offset.length() ?? 0;
  // The models and pin presentation subscribers consume the same snapshot.
  const offsets = useMemo(
    () =>
      layout && center && directCenters && distance
        ? explodedGroupOffsets(
            { directCenters, memberById: layout.memberById },
            center,
            distance,
          )
        : undefined,
    [layout, center, directCenters, distance],
  );
  return {
    generation: inspection.generation,
    center,
    offset: pose?.offset ?? null,
    inspecting: Boolean(pose?.dragging || distance),
    offsets,
    setPose: (next: ExplodedGroupPose | null) =>
      setInspection((current) => {
        if (current.generation !== inspection.generation) return current;
        if (!next) return { ...current, pose: null, reference: null };
        const frozen =
          current.reference ??
          (layout?.center && {
            center: layout.center,
            directCenters: layout.directCenters,
          });
        return frozen ? { ...current, pose: next, reference: frozen } : current;
      }),
  };
}
