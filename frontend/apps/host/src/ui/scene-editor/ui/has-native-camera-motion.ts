import { Vector3, type Quaternion } from "three";
import { createProjectTimeline } from "@camera-path/trajectory-math/lib/create-project-timeline";
import { interpolationWeight } from "@camera-path/trajectory-math/lib/interpolation-weight";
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
      // Use Play's resolved pose for both held cuts and continuous spans.
      const playback = createProjectTimeline(trajectory);
      const initial = playback.poseAt(0)?.quaternion;
      if (!initial) return false;
      const rotatesAt = (seconds: number) => {
        const rotation = playback.poseAt(seconds)?.quaternion;
        return !!rotation && rotationChanged(initial, rotation);
      };
      if (authored.keys.some(({ time_seconds }) => rotatesAt(time_seconds)))
        return true;

      for (let i = 1; i < authored.keys.length; i++) {
        const left = authored.keys[i - 1];
        const right = authored.keys[i];
        // The API materializes smoothstep by default; an omitted value in a
        // compiled snapshot uses the seconds sampler's hold default.
        const interpolation = left.interpolation_to_next ?? "hold";
        const span = right.time_seconds - left.time_seconds;
        const start = Math.max(0, left.time_seconds);
        const end = Math.min(playback.duration, right.time_seconds);
        if (interpolation === "hold" || !(span > 0 && end > start)) continue;

        const degrees = Math.max(
          ...(["yaw_deg", "pitch_deg", "roll_deg"] as const).map((axis) =>
            Math.abs(
              (right.orientation[axis] ?? 0) - (left.orientation[axis] ?? 0),
            ),
          ),
        );
        if (!(degrees > 0 && Number.isFinite(degrees))) continue;
        let low = (start - left.time_seconds) / span;
        let high = (end - left.time_seconds) / span;
        const from = interpolationWeight(low, interpolation);
        const to = interpolationWeight(high, interpolation);
        // Equivalent endpoint quaternions can hide a whole turn. Inspect
        // within the clipped span, no more than 90° into its largest channel,
        // so a double (or larger) turn cannot alias at a fixed midpoint.
        const target = from + Math.min((to - from) / 2, 90 / degrees);
        if (!(target > from && target < to)) continue;
        if (interpolation === "linear") low = high = target;
        else {
          // Invert the sampler's monotone smoothstep at a bounded cost.
          for (let step = 0; step < 48; step++) {
            const middle = (low + high) / 2;
            if (interpolationWeight(middle, interpolation) < target)
              low = middle;
            else high = middle;
          }
        }
        if (rotatesAt(left.time_seconds + ((low + high) / 2) * span))
          return true;
      }
      return false;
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
