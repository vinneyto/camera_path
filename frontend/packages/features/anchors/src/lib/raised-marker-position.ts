import type { Vec3 } from "@camera-path/types/project";

export function raisedMarkerPosition(base: Vec3, lift: number): Vec3 | null {
  if (!Number.isFinite(lift)) return null;
  const y = base[1] + lift;
  return Number.isFinite(y) ? [base[0], y, base[2]] : null;
}
