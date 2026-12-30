import { interpolationWeight } from "./interpolation-weight";
import type { Interpolation } from "@camera-path/types/project";

/** Inspect one ordered track at absolute project time. Keys on other tracks have no effect. */
export function sampleSecondsTrack<
  Key extends { time_seconds: number; interpolation_to_next?: Interpolation },
  Value,
>(
  keys: readonly Key[],
  seconds: number,
  fallback: Value,
  value: (key: Key) => Value,
  blend?: (left: Value, right: Value, weight: number) => Value,
  defaultInterpolation: Interpolation = "hold",
): Value {
  if (!keys.length) return fallback;
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (keys[middle].time_seconds <= seconds) low = middle + 1;
    else high = middle;
  }
  const left = keys[Math.max(0, low - 1)];
  const right = keys[low];
  if (!blend || !right || right === left || left.time_seconds === seconds) {
    return value(left);
  }
  const weight = interpolationWeight(
    (seconds - left.time_seconds) / (right.time_seconds - left.time_seconds),
    left.interpolation_to_next ?? defaultInterpolation,
  );
  return blend(value(left), value(right), weight);
}
