import { Vector3 } from "three";
import type { CubicBezier3D } from "@camera-path/types/trajectory";

export function evaluateBezier(
  segment: CubicBezier3D,
  t: number,
  out = new Vector3(),
): Vector3 {
  const u = 1 - t;
  const a = u * u * u,
    b = 3 * u * u * t,
    c = 3 * u * t * t,
    d = t * t * t;
  const { p0, p1, p2, p3 } = segment;
  return out.set(
    p0[0] * a + p1[0] * b + p2[0] * c + p3[0] * d,
    p0[1] * a + p1[1] * b + p2[1] * c + p3[1] * d,
    p0[2] * a + p1[2] * b + p2[2] * c + p3[2] * d,
  );
}
