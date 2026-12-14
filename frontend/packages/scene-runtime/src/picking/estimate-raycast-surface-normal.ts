import { Raycaster, Vector3, type Object3D, type Ray } from "three";
import type { SceneSurfacePoint } from "../surface/model/scene-surface-types";

export function estimateRaycastSurfaceNormal(
  target: Object3D,
  ray: Ray,
  point: Vector3,
): SceneSurfacePoint | null {
  // Splat raycasts may only return a depth. Use two nearby parallel rays on
  // the same surface to fit a tangent plane, rejecting misses and depth jumps.
  const depth = ray.origin.distanceTo(point);
  const step = Math.max(0.002, Math.min(0.08, depth * 0.003));
  const side = new Vector3(0, 1, 0);
  if (Math.abs(ray.direction.y) > 0.9) side.set(1, 0, 0);
  side.cross(ray.direction).normalize();
  const up = new Vector3().crossVectors(ray.direction, side).normalize();
  const raycaster = new Raycaster(
    undefined,
    undefined,
    Math.max(0, depth - step * 6),
    depth + step * 6,
  );
  raycaster.layers.enableAll();
  function sample(axis: Vector3) {
    raycaster.ray.origin.copy(ray.origin).addScaledVector(axis, step);
    raycaster.ray.direction.copy(ray.direction);
    return raycaster
      .intersectObject(target, false)[0]
      ?.point.clone()
      .sub(point);
  }
  const a = sample(side);
  const b = sample(up);
  if (!a || !b || a.length() > step * 6 || b.length() > step * 6) return null;
  const normal = a.cross(b).normalize();
  if (normal.dot(ray.direction) > 0) normal.negate();
  return normal.lengthSq() > 0 ? normal.toArray() : null;
}
