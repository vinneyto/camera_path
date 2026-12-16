import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import type { Vec3 } from "@camera-path/types/project";
import { Vector3 } from "three";

export function fitDirectionalLight(
  direction: Vec3,
  bounds?: Pick<SceneSurfaceBounds, "min" | "max"> | null,
) {
  const center = new Vector3();
  let radius = 5;
  if (bounds?.min && bounds.max) {
    const min = new Vector3(...bounds.min);
    const max = new Vector3(...bounds.max);
    center.addVectors(min, max).multiplyScalar(0.5);
    radius = Math.max(1, min.distanceTo(max) * 0.55);
  }
  const maxComponent = Math.max(...direction.map(Math.abs));
  const [x, y, z] = direction;
  const offset = new Vector3(
    x / maxComponent,
    y / maxComponent,
    z / maxComponent,
  )
    .normalize()
    .multiplyScalar(2 * radius);
  // Direction points from the source toward the project, not from the target to the source.
  return {
    center: center.toArray(),
    position: center.sub(offset).toArray(),
    radius,
  };
}
