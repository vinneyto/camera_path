import { Matrix4, Quaternion, Vector3 } from "three";

/** World Y up; deterministic X-up fallback near the vertical; identity for a zero direction. */
export function forwardRotation(direction: Vector3): Quaternion {
  if (direction.lengthSq() < 1e-20) return new Quaternion();
  direction.normalize();
  const up = new Vector3(0, 1, 0);
  if (Math.abs(direction.dot(up)) > 0.999) up.set(1, 0, 0);
  return new Quaternion()
    .setFromRotationMatrix(new Matrix4().lookAt(new Vector3(), direction, up))
    .normalize();
}
