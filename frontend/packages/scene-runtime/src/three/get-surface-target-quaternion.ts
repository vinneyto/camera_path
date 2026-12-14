import type { Vec3 } from "@camera-path/types/project";
import { Quaternion, Vector3 } from "three";

export function getSurfaceTargetQuaternion(normal: Vec3 = [0, 1, 0]) {
  return new Quaternion().setFromUnitVectors(
    new Vector3(0, 0, 1),
    new Vector3(...normal).normalize(),
  );
}
