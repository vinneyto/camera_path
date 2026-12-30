import type { ExplodeTrack } from "@camera-path/types/api";
import { sampleSecondsTrack } from "./sample-seconds-track";

/** Keyed spread holds its endpoints, and interpolates only between its own keys. */
export function evaluateGroupExplode(track: ExplodeTrack, seconds: number) {
  if (
    track.enabled === false ||
    !track.keys.length ||
    !Number.isFinite(seconds)
  )
    return null;
  return {
    spreadMetres: sampleSecondsTrack(
      track.keys,
      seconds,
      0,
      (key) => key.spread_metres,
      (left, right, weight) => (1 - weight) * left + weight * right,
      "linear",
    ),
  };
}
