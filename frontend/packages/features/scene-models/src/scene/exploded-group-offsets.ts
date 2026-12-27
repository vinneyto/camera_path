import type { Vector3 } from "three";
import type { ExplodedGroupLayout } from "./resolve-exploded-group";

const METRES_PER_SPREAD_UNIT = 1;

export function explodedGroupOffsets(
  layout: Pick<ExplodedGroupLayout, "directCenters" | "memberById">,
  center: Vector3,
  distanceMetres: number,
) {
  const offsets = new Map<string, Vector3>();
  if (distanceMetres === 0) return offsets;
  const spread = distanceMetres / METRES_PER_SPREAD_UNIT;
  const translations = new Map(
    Array.from(
      layout.directCenters,
      ([id, position]) =>
        [id, position.clone().sub(center).multiplyScalar(spread)] as const,
    ),
  );
  // Every descendant takes exactly its direct member's world translation.
  for (const [id, member] of layout.memberById) {
    const offset = translations.get(member);
    if (offset) offsets.set(id, offset);
  }
  return offsets;
}
