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
  return {
    duration,
    secondsAtLegacyProgress: (progress: number) =>
      timeAtPathPosition(table, progress),
    frameAt(seconds: number) {
      const elapsed = Math.min(
        duration,
        Math.max(0, Number.isNaN(seconds) ? 0 : seconds),
      );
      const pathPosition = table.length
        ? pathPositionAtTime(table, elapsed)
        : 0;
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
