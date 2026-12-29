import type { DropInTrack } from "@camera-path/types/api";
import type { TimelinePresentationSample } from "@camera-path/types/timeline-presentation";

/** The start is displaced. At the end the authored transform owns the placement again. */
export function sampleDirectionalDrop(
  track: DropInTrack,
  seconds: number,
):
  Extract<TimelinePresentationSample, { property: "worldOffset" }> | undefined {
  const { start_seconds: start, duration_seconds: duration } = track;
  if (
    track.enabled === false ||
    !Number.isFinite(seconds) ||
    seconds < start ||
    seconds >= start + duration
  )
    return;
  const [x, y, z] = track.direction ?? [0, 1, 0];
  // Divide by the largest component before normalizing. Finite directions can
  // otherwise overflow or underflow when measuring their length.
  const magnitude = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
  if (!Number.isFinite(magnitude) || magnitude === 0) return;
  const nx = x / magnitude;
  const ny = y / magnitude;
  const nz = z / magnitude;
  const t = (seconds - start) / duration;
  const distance = track.distance_metres * ((1 - t) ** 2 * (1 + 2 * t));
  const length = Math.hypot(nx, ny, nz);
  return {
    target: track.target,
    property: "worldOffset",
    value: [
      (nx / length) * distance,
      (ny / length) * distance,
      (nz / length) * distance,
    ],
  };
}
