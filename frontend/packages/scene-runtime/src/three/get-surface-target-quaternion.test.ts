import { Vector3 } from "three";
import { expect, it } from "vitest";
import { getSurfaceTargetQuaternion } from "./get-surface-target-quaternion";

it.each([
  [0, 1, 0],
  [1, 0, 0],
  [1, 1, -2],
  [0, 0, -1],
] as const)(
  "aligns the front axis of the ring to the world-space hit normal (%i, %i, %i)",
  (x, y, z) => {
    const normal = new Vector3(x, y, z).normalize();
    const front = new Vector3(0, 0, 1).applyQuaternion(
      getSurfaceTargetQuaternion([x, y, z]),
    );
    expect(front.distanceTo(normal)).toBeCloseTo(0);
  },
);
