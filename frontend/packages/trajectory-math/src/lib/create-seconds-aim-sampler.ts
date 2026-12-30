import type { CompiledSecondsAimTrack } from "@camera-path/types/api";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import { Quaternion, Vector3 } from "three";
import type { getProjectClock } from "./get-project-clock";
import { locateOnPath } from "./locate-on-path";
import { sampleSecondsTrack } from "./sample-seconds-track";

export function createSecondsAimSampler(
  trajectory: CompiledTrajectory,
  track: CompiledSecondsAimTrack,
  clock: ReturnType<typeof getProjectClock>,
) {
  const upAxis = new Vector3(0, 1, 0);
  const rightAxis = new Vector3(1, 0, 0);
  const worldUp = new Vector3(...trajectory.camera_track.world_up).normalize();
  const basis = new Quaternion().setFromUnitVectors(
    upAxis,
    worldUp.lengthSq() ? worldUp : upAxis,
  );
  const fromWorld = basis.clone().invert();
  const directions = track.keys.map((key) => {
    const progress = clock.frameAt(key.time_seconds).cameraProgress ?? 0;
    const { position, tangent } = locateOnPath(trajectory, progress);
    const direction =
      key.aim.kind === "follow_path"
        ? tangent.multiplyScalar(key.aim.direction === "backward" ? -1 : 1)
        : key.target_position
          ? new Vector3(...key.target_position).sub(position)
          : undefined;
    if (direction && direction.lengthSq() >= 1e-8)
      return direction.normalize().applyQuaternion(fromWorld);
  });

  // An unusably close or deleted target inherits the previous usable aim.
  // At the start use the first usable aim, or straight ahead if none exists.
  let direction =
    directions.find((value) => value !== undefined) ?? new Vector3(0, 0, -1);
  const horizontal = (vector: Vector3) => Math.hypot(vector.x, vector.z);
  const heading = (vector: Vector3) => Math.atan2(-vector.x, -vector.z);
  const poleBand = 1e-3;
  const headingWeight = (length: number) => {
    const weight = Math.min(1, length / poleBand);
    return weight * weight * (3 - 2 * weight);
  };
  let yaw = 0;
  const controls = track.keys.map((key, index) => {
    direction = directions[index] ?? direction;
    const length = horizontal(direction);
    if (length > 0 && directions[index]) {
      const delta = heading(direction) - yaw;
      let turn = Math.atan2(Math.sin(delta), Math.cos(delta));
      // Resolve a half turn in the positive direction, including -π ties.
      if (Math.abs(Math.abs(turn) - Math.PI) < 1e-7) turn = Math.PI;
      // Horizontal azimuth loses meaning at the pole. Blend its influence
      // continuously so tiny target changes cannot flip the camera's up vector.
      yaw += turn * headingWeight(length);
    }
    return {
      ...key,
      interpolation_to_next: key.interpolation_to_next ?? "smoothstep",
      angles: [yaw, Math.atan2(direction.y, length)] as const,
    };
  });

  return (seconds: number) => {
    const [yaw, pitch] = sampleSecondsTrack(
      controls,
      seconds,
      [0, 0] as readonly [number, number],
      (key) => key.angles,
      (left, right, weight) => [
        left[0] + (right[0] - left[0]) * weight,
        left[1] + (right[1] - left[1]) * weight,
      ],
    );
    return basis
      .clone()
      .multiply(new Quaternion().setFromAxisAngle(upAxis, yaw))
      .multiply(new Quaternion().setFromAxisAngle(rightAxis, pitch));
  };
}
