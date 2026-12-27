"use client";

import { useLayoutEffect } from "react";
import { Mesh, type Object3D } from "three";
import { GROUP_FOCUS_OUTSIDE_LAYER } from "./group-focus-layer";

/** Mark existing meshes without replacing or editing their materials. */
export function useGroupFocusLayer(
  target: Object3D | null | undefined,
  outside: boolean | undefined,
) {
  useLayoutEffect(() => {
    if (!outside || !target) return;
    const enrolled: Mesh[] = [];
    target.traverse((object) => {
      if (
        !(object instanceof Mesh) ||
        object.layers.isEnabled(GROUP_FOCUS_OUTSIDE_LAYER)
      )
        return;
      object.layers.enable(GROUP_FOCUS_OUTSIDE_LAYER);
      enrolled.push(object);
    });
    return () => {
      for (const mesh of enrolled)
        mesh.layers.disable(GROUP_FOCUS_OUTSIDE_LAYER);
    };
  }, [outside, target]);
}
