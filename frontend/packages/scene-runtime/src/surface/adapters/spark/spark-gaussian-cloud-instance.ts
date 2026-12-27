import type { SplatMesh } from "@sparkjsdev/spark";
import { createSparkGroupFocusModifier } from "./create-spark-group-focus-modifier";
import type { Intersection, Object3D, Ray } from "three";
import { Sphere } from "three";
import { selectGaussianInteractionGain } from "../../select-gaussian-interaction-gain";
import { estimateRaycastSurfaceNormal } from "../../../picking/estimate-raycast-surface-normal";

import type { GaussianCloudInstance } from "@camera-path/scene-runtime/surface/model/gaussian-rendering-backend";
import type {
  SceneSurfaceBounds,
  SceneSurfaceHit,
} from "@camera-path/scene-runtime/surface/model/scene-surface-types";

export class SparkGaussianCloudInstance implements GaussianCloudInstance {
  readonly bounds: SceneSurfaceBounds;
  readonly object: SplatMesh;
  private disposed = false;
  private interactionGain = 1;
  private focusModifier?: ReturnType<typeof createSparkGroupFocusModifier>;

  constructor(
    mesh: SplatMesh,
    private readonly onDispose: () => void,
  ) {
    this.object = mesh;
    mesh.updateWorldMatrix(true, false);
    const box = mesh.getBoundingBox().clone().applyMatrix4(mesh.matrixWorld);
    const sphere = box.getBoundingSphere(new Sphere());
    this.bounds = {
      center: sphere.center.toArray(),
      radius: sphere.radius,
      min: box.min.toArray(),
      max: box.max.toArray(),
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.object.dispose();
    this.onDispose();
  }

  setInteractionState(hovered: boolean, selected: boolean): void {
    const gain = selectGaussianInteractionGain(hovered, selected);
    if (this.disposed || this.interactionGain === gain) return;
    this.object.recolor.multiplyScalar(gain / this.interactionGain);
    this.interactionGain = gain;
  }

  setGroupFocusOutside(outside: boolean): void {
    if (this.disposed) return;
    const existing = this.object.covWorldModifiers ?? [];
    if (outside) this.focusModifier ??= createSparkGroupFocusModifier();
    const modifier = this.focusModifier;
    if (!modifier || outside === existing.includes(modifier)) return;
    this.object.covWorldModifiers = outside
      ? [...existing, modifier]
      : existing.filter((item) => item !== modifier);
    this.object.updateGenerator();
  }

  getHit(intersection: Intersection<Object3D>, ray: Ray): SceneSurfaceHit {
    return {
      normal: ray.direction.clone().negate().normalize().toArray(),
      position: intersection.point.toArray(),
      resolveSurfaceNormal: () =>
        estimateRaycastSurfaceNormal(this.object, ray, intersection.point),
    };
  }
}
