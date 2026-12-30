import { Vector3 } from "three";
import type {
  CameraPositionTrack,
  TrajectoryReference,
} from "@camera-path/types/api";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { locateOnPath } from "./locate-on-path";
import { sampleSecondsTrack } from "./sample-seconds-track";

export function sampleNativePosition(
  trajectory: CompiledTrajectory,
  track: CameraPositionTrack,
  seconds: number,
): Vector3 {
  const sampleRoute = (reference: TrajectoryReference) => {
    const curve = trajectory.trajectory_objects?.find(
      ({ id }) => id === reference.trajectory_id,
    );
    if (!curve) throw new Error("Missing referenced trajectory");
    return locateOnPath(curve, reference.u).position;
  };
  const resolve = (value: CameraPositionTrack["keys"][number]["value"]) =>
    value.kind === "world"
      ? new Vector3(...value.position)
      : sampleRoute(value);
  const value = sampleSecondsTrack(
    track.keys,
    seconds,
    track.keys[0].value,
    (key) => key.value,
    (left, right, weight) =>
      left.kind === "trajectory" &&
      right.kind === "trajectory" &&
      left.trajectory_id === right.trajectory_id
        ? { ...left, u: left.u + (right.u - left.u) * weight }
        : {
            kind: "world" as const,
            position: resolve(left).lerp(resolve(right), weight).toArray(),
          },
    "linear",
  );
  return resolve(value);
}
