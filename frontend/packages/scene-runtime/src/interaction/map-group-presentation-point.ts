import type { Vec3 } from "@camera-path/types/project";
import type { Vector3 } from "three";

/** Group inspection is a world translation, never a change to the affine basis. */
export function mapGroupPresentationPoint(
  point: Vec3,
  offset: Vector3 | undefined,
  to: "display" | "assembled" = "display",
): Vec3 {
  if (!offset) return point;
  const sign = to === "display" ? 1 : -1;
  return [
    point[0] + sign * offset.x,
    point[1] + sign * offset.y,
    point[2] + sign * offset.z,
  ];
}
