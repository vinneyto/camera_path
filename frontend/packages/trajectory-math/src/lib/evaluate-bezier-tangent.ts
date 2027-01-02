import { Vector3 } from "three";
import type { CubicBezier3D } from "@camera-path/types/trajectory";

export function evaluateBezierTangent(
  segment: CubicBezier3D,
  t: number,
  out = new Vector3(),
): Vector3 {
  const u = 1 - t;
  const a = 3 * u * u,
    b = 6 * u * t,
    c = 3 * t * t;
  const { p0, p1, p2, p3 } = segment;
  return out
    .set(
      (p1[0] - p0[0]) * a + (p2[0] - p1[0]) * b + (p3[0] - p2[0]) * c,
      (p1[1] - p0[1]) * a + (p2[1] - p1[1]) * b + (p3[1] - p2[1]) * c,
      (p1[2] - p0[2]) * a + (p2[2] - p1[2]) * b + (p3[2] - p2[2]) * c,
    )
    .normalize();
}
