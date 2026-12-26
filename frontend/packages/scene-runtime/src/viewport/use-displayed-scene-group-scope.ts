"use client";

import { useMemo } from "react";
import { useSceneInteraction } from "@camera-path/store";
import type { SceneObject } from "@camera-path/types/api";
import { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";

/** Stable displayed hierarchy and edit scope for viewport tools. IDs remain the saved placement IDs. */
export function useDisplayedSceneGroupScope(
  objects: readonly SceneObject[],
  enabled: boolean,
) {
  const { groupPath } = useSceneInteraction();
  // Downstream viewport registrations must not churn on hover, selection or bounds refresh.
  return useMemo(
    () =>
      enabled
        ? { ...createSceneGroupScope(objects, groupPath), objects }
        : null,
    [objects, enabled, groupPath],
  );
}
