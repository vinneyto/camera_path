import { Box3, Vector3 } from "three";
import type { SceneObject } from "@camera-path/types/api";
import type { SceneSurfaceBounds } from "../surface/model/scene-surface-types";

export interface ExplodedGroupLayout {
  center: Vector3 | null;
  directCenters: ReadonlyMap<string, Vector3>;
  memberById: ReadonlyMap<string, string>;
}

export function resolveGroupRadialLayout(
  objects: readonly SceneObject[],
  directMember: (id: string) => string | null,
  bounds: Readonly<Record<string, SceneSurfaceBounds>>,
  visible: (id: string) => boolean,
): ExplodedGroupLayout {
  const memberBoxes = new Map<string, Box3>();
  const memberById = new Map<string, string>();
  const box = new Box3();
  for (const object of objects) {
    const member = directMember(object.id);
    // Lighting remains authored; neither lights nor skyboxes are part geometry.
    if (!member || object.light || object.skybox) continue;
    memberById.set(object.id, member);
    const surface = bounds[object.id];
    if (!visible(object.id) || !surface || object.group) continue;
    // Assets don't carry physical mass. Approximate the center by the union of
    // ready, eligible, assembled world-space geometry bounds (sphere extents
    // when an adapter has no box). Never use exploded bounds or group pivots.
    const min = surface.min
      ? new Vector3(...surface.min)
      : new Vector3(...surface.center).addScalar(-surface.radius);
    const max = surface.max
      ? new Vector3(...surface.max)
      : new Vector3(...surface.center).addScalar(surface.radius);
    if ([min.x, min.y, min.z, max.x, max.y, max.z].every(Number.isFinite)) {
      const memberBox = memberBoxes.get(member) ?? new Box3();
      memberBoxes.set(member, memberBox.expandByPoint(min).expandByPoint(max));
    }
  }
  const directCenters = new Map<string, Vector3>();
  for (const [member, memberBox] of memberBoxes) {
    box.union(memberBox);
    directCenters.set(member, memberBox.getCenter(new Vector3()));
  }
  // Pending/geometry-less members have no reference and do not move until
  // their first bounds arrive. Subgroups already represented by any ready
  // descendant can move as a unit, including descendants that arrive later.
  return {
    center: box.isEmpty() ? null : box.getCenter(new Vector3()),
    directCenters,
    memberById,
  };
}
