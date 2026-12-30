import { Quaternion, Vector3 } from "three";
import type {
  CameraRotationTrack,
  TrajectoryReference,
} from "@camera-path/types/api";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { forwardRotation } from "./forward-rotation";
import { interpolationWeight } from "./interpolation-weight";
import { locateOnPath } from "./locate-on-path";

export function sampleNativeOrientation(
  trajectory: CompiledTrajectory,
  track: CameraRotationTrack,
  seconds: number,
  position: Vector3,
): Quaternion {
  const resolveRoute = (value: TrajectoryReference) => {
    const curve = trajectory.trajectory_objects?.find(
      ({ id }) => id === value.trajectory_id,
    );
    if (!curve) throw new Error("Missing referenced trajectory");
    const sample = locateOnPath(curve, value.u);
    if (sample.tangent.lengthSq() > 0) return forwardRotation(sample.tangent);
    // Cubics may have stationary endpoints. Use their directed one-sided secant.
    const a = locateOnPath(curve, Math.max(0, value.u - 1e-5)).position;
    const b = locateOnPath(curve, Math.min(1, value.u + 1e-5)).position;
    return forwardRotation(b.sub(a));
  };
  const resolve = (value: CameraRotationTrack["keys"][number]["value"]) => {
    if (value.kind === "quaternion")
      return new Quaternion(...value.quaternion).normalize();
    if (value.kind === "trajectory") return resolveRoute(value);
    return forwardRotation(new Vector3(...value.target).sub(position));
  };
  const keys = track.keys;
  const upper = keys.findIndex((key) => key.time_seconds > seconds);
  if (upper === 0) return resolve(keys[0].value);
  if (upper < 0) return resolve(keys[keys.length - 1].value);
  const left = keys[upper - 1],
    right = keys[upper];
  const weight = interpolationWeight(
    (seconds - left.time_seconds) / (right.time_seconds - left.time_seconds),
    left.interpolation_to_next ?? "linear",
  );
  const a = left.value,
    b = right.value;
  if (
    a.kind === "trajectory" &&
    b.kind === "trajectory" &&
    a.trajectory_id === b.trajectory_id
  ) {
    return resolveRoute({ ...a, u: a.u + (b.u - a.u) * weight });
  }
  if (a.kind === "look_at" && b.kind === "look_at") {
    return forwardRotation(
      new Vector3(...a.target)
        .lerp(new Vector3(...b.target), weight)
        .sub(position),
    );
  }
  return resolve(a).slerp(resolve(b), weight).normalize();
}
