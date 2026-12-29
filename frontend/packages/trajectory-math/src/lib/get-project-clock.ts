import {
  DEFAULT_PROJECT_DURATION_SECONDS,
  type PlaybackTrajectory,
} from "@camera-path/types/timeline-views";
import { createPlaybackTable } from "./create-playback-table";
import { pathPositionAtTime } from "./path-position-at-time";
import { sampleSecondsTrack } from "./sample-seconds-track";
import { timeAtPathPosition } from "./time-at-path-position";

// Compiled snapshots are immutable. RAF, viewport effects and transport
// controls share the exact same legacy inverse table for that snapshot.
const clocks = new WeakMap<PlaybackTrajectory, ReturnType<typeof buildClock>>();
const fallback = buildClock(null);

function buildClock(route: PlaybackTrajectory | null) {
  const table = route ? createPlaybackTable(route) : [];
  const legacyDuration = table.at(-1)?.time ?? 0;
  const duration =
    route?.timeline?.duration_seconds ??
    (legacyDuration > 0 && Number.isFinite(legacyDuration)
      ? legacyDuration
      : DEFAULT_PROJECT_DURATION_SECONDS);
  const progress = route?.timeline?.camera_progress;
  const track = progress === undefined ? "legacy" : progress;
  const hasRoute = !!route && route.total_length > 0;
  const secondsAtLegacyProgress = (progress: number) =>
    timeAtPathPosition(table, progress);
  const camera = route?.camera_track;
  const orientation = route?.timeline?.orientation;
  const focus = route?.timeline?.depth_of_field;
  const legacyKeys = hasRoute
    ? [
        ...route.motion_profile.keyframes,
        ...(!route?.timeline?.aim || route.timeline.aim === "legacy"
          ? (camera?.keyframes ?? [])
          : []),
        ...(!orientation || orientation === "legacy"
          ? (camera?.orientation_keyframes ?? [])
          : []),
        ...(!focus || focus === "legacy"
          ? (camera?.depth_of_field_keyframes ?? [])
          : []),
      ]
        .map(({ path_position: pathPosition }) => ({
          pathPosition,
          time: secondsAtLegacyProgress(pathPosition),
        }))
        .sort((a, b) => a.pathPosition - b.pathPosition)
    : [];
  // Distinct positions can share one representable second. Only the last
  // position is reachable then, except at the clock's fixed endpoints.
  const legacyKeyAtTime = new Map(
    legacyKeys.map(({ time, pathPosition }) => [time, pathPosition]),
  );
  const legacyPathPositionAtTime = (elapsed: number) => {
    const position = pathPositionAtTime(table, elapsed);
    // Keep the existing start/end samples, including playback past route end.
    if (!legacyKeys.length || elapsed <= 0 || elapsed >= legacyDuration)
      return position;

    let low = 0;
    let high = legacyKeys.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (legacyKeys[middle].time <= elapsed) low = middle + 1;
      else high = middle;
    }
    const previous = legacyKeys[low - 1];
    const next = legacyKeys[low];
    // Correct only samples on the wrong side of an exact key boundary.
    if (next && position >= next.pathPosition) {
      // The inverse rounded up to a key the clock hasn't reached. Use the
      // preceding representable progress, not an epsilon window around it.
      const bits = new DataView(new ArrayBuffer(8));
      bits.setFloat64(0, next.pathPosition);
      bits.setBigUint64(0, bits.getBigUint64(0) - BigInt(1));
      return bits.getFloat64(0);
    }
    return Math.max(position, previous?.pathPosition ?? 0);
  };
  return {
    duration,
    secondsAtLegacyProgress,
    seekableSecondsAtLegacyProgress(progress: number) {
      const seconds = secondsAtLegacyProgress(progress);
      if (!(seconds >= 0 && seconds <= duration)) return null;
      const reachable =
        seconds === 0
          ? 0
          : seconds === legacyDuration
            ? 1
            : legacyKeyAtTime.get(seconds);
      return reachable === progress ? seconds : null;
    },
    frameAt(seconds: number) {
      const elapsed = Math.min(
        duration,
        Math.max(0, Number.isNaN(seconds) ? 0 : seconds),
      );
      const pathPosition = legacyPathPositionAtTime(elapsed);
      const cameraProgress =
        !hasRoute || track === null
          ? null
          : track === "legacy"
            ? pathPosition
            : track.enabled === false
              ? null
              : sampleSecondsTrack(
                  track.keys,
                  elapsed,
                  0,
                  (key) => key.progress,
                  (left, right, weight) => left + (right - left) * weight,
                );
      return { elapsed, pathPosition, cameraProgress };
    },
  };
}

export function getProjectClock(route: PlaybackTrajectory | null) {
  if (!route) return fallback;
  const cached = clocks.get(route);
  if (cached) return cached;
  const result = buildClock(route);
  clocks.set(route, result);
  return result;
}
