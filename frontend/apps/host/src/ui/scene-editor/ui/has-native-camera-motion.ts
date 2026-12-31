import { Vector3, type Quaternion } from "three";
import { createProjectTimeline } from "@camera-path/trajectory-math/lib/create-project-timeline";
import { sampleNativePosition } from "@camera-path/trajectory-math/lib/sample-native-position";
import { sampleNativeOrientation } from "@camera-path/trajectory-math/lib/sample-native-orientation";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import type { TrajectoryReference } from "@camera-path/types/api";

const ROTATION_ROUNDOFF = 8 * Number.EPSILON;
const motion = new WeakMap<CompiledTrajectory, boolean>();

export function hasNativeCameraMotion(trajectory: CompiledTrajectory) {
  const cached = motion.get(trajectory);
  if (cached !== undefined) return cached;

  function coversCurve(a: TrajectoryReference, b: TrajectoryReference) {
    return (
      a.trajectory_id === b.trajectory_id &&
      a.u !== b.u &&
      (trajectory.trajectory_objects?.find(({ id }) => id === a.trajectory_id)
        ?.total_length ?? 0) > 0
    );
  }

  function rotationChanged(previous: Quaternion, next: Quaternion) {
    const sign = previous.dot(next) < 0 ? -1 : 1;
    const components = next.toArray();
    return previous
      .toArray()
      .some(
        (axis, i) => Math.abs(axis - sign * components[i]) > ROTATION_ROUNDOFF,
      );
  }

  function evaluate() {
    const timeline = trajectory.timeline;
    const positions = timeline?.camera_position?.keys;
    if (!positions?.length) return false;
    const fovs = timeline?.camera_fov?.keys;
    if (fovs?.some((key) => key.fov_degrees !== fovs[0].fov_degrees))
      return true;

    const points = positions.map((key) =>
      sampleNativePosition(
        trajectory,
        {
          kind: "camera_position",
          keys: [key],
        },
        key.time_seconds,
      ),
    );
    if (points.some((point) => !point.equals(points[0]))) return true;
    for (let i = 1; i < positions.length; i++) {
      const left = positions[i - 1];
      const a = left.value,
        b = positions[i].value;
      // A same-curve interpolation travels a nonzero arc, not a lerp of
      // its endpoints. This includes closed loops and returning cubics.
      if (
        left.interpolation_to_next !== "hold" &&
        a.kind === "trajectory" &&
        b.kind === "trajectory" &&
        coversCurve(a, b)
      )
        return true;
    }

    const nativeRotation = timeline?.camera_orientation;
    if (!nativeRotation) {
      const authored = timeline?.orientation;
      if (!authored || authored === "legacy" || authored.keys.length < 2)
        return false;
      // A fixed native position can still inherit the legacy route's
      // quaternion. Evaluate at the authored orientation boundaries with the
      // same pose evaluator as Play, not merely by the presence of the track.
      const playback = createProjectTimeline(trajectory);
      const initial = playback.poseAt(0)?.quaternion;
      return (
        !!initial &&
        authored.keys.some(({ time_seconds }) => {
          const rotation = playback.poseAt(time_seconds)?.quaternion;
          return !!rotation && rotationChanged(initial, rotation);
        })
      );
    }

    const point = points[0];
    const rotations = nativeRotation.keys;
    const orientations = rotations.map((key) =>
      sampleNativeOrientation(
        trajectory,
        {
          kind: "camera_orientation",
          keys: [key],
        },
        key.time_seconds,
        point,
      ),
    );
    for (let i = 1; i < rotations.length; i++) {
      if (rotationChanged(orientations[i - 1], orientations[i])) return true;
      const left = rotations[i - 1];
      if (left.interpolation_to_next === "hold") continue;
      const a = left.value,
        b = rotations[i].value;
      // Do not infer constant tangent from equal endpoint quaternions.
      if (
        a.kind === "trajectory" &&
        b.kind === "trajectory" &&
        coversCurve(a, b)
      )
        return true;
      if (a.kind === "look_at" && b.kind === "look_at") {
        // Unlike quaternion interpolation, the renderer lerps the targets.
        // Two degenerate directions stay degenerate (convex ball). Otherwise
        // only a single forward ray guarantees a fixed view through the span.
        const from = new Vector3(...a.target).sub(point);
        const to = new Vector3(...b.target).sub(point);
        if (from.lengthSq() < 1e-20 && to.lengthSq() < 1e-20) continue;
        from.normalize();
        to.normalize();
        if (
          from.dot(to) < 0 ||
          from.cross(to).lengthSq() > ROTATION_ROUNDOFF ** 2
        )
          return true;
      }
    }
    return false;
  }

  const moving = evaluate();
  motion.set(trajectory, moving);
  return moving;
}
