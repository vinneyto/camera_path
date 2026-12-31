import type { CompiledTrajectory } from "@camera-path/types/trajectory";

export function hasNativeCameraMotion(
  timeline: CompiledTrajectory["timeline"],
) {
  const positions = timeline?.camera_position?.keys;
  const rotations = timeline?.camera_orientation?.keys;
  const fovs = timeline?.camera_fov?.keys;
  const p = positions?.[0]?.value;
  const r = rotations?.[0]?.value;
  const fov = fovs?.[0]?.fov_degrees;

  // Compare each channel independently. Key metadata and unrelated key times
  // do not move a camera. Distinct curve coordinates can traverse a loop even
  // when the endpoint poses coincide, so do not compare only sampled endpoints.
  return (
    !!(
      p &&
      positions?.some(({ value }) => {
        if (p.kind === "world" && value.kind === "world")
          return p.position.some((axis, i) => axis !== value.position[i]);
        if (p.kind === "trajectory" && value.kind === "trajectory")
          return p.trajectory_id !== value.trajectory_id || p.u !== value.u;
        return true;
      })
    ) ||
    !!(
      r &&
      rotations?.some(({ value }) => {
        if (r.kind === "quaternion" && value.kind === "quaternion")
          return (
            !r.quaternion.every((axis, i) => axis === value.quaternion[i]) &&
            !r.quaternion.every((axis, i) => axis === -value.quaternion[i])
          );
        if (r.kind === "look_at" && value.kind === "look_at")
          return r.target.some((axis, i) => axis !== value.target[i]);
        if (r.kind === "trajectory" && value.kind === "trajectory")
          return r.trajectory_id !== value.trajectory_id || r.u !== value.u;
        return true;
      })
    ) ||
    !!fovs?.some(({ fov_degrees }) => fov_degrees !== fov)
  );
}
