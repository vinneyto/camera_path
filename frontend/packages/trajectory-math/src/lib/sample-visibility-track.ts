import type {
  TimelinePresentationSample,
  TimelinePresentationTrack,
} from "@camera-path/types/timeline-presentation";
import { sampleSecondsTrack } from "./sample-seconds-track";

export type TimelineVisibilityTrack = Extract<
  TimelinePresentationTrack,
  { property: "visible" }
>;

export type TimelineVisibilitySample = Extract<
  TimelinePresentationSample,
  { property: "visible" }
>;

/** Sample a step gate. Before its first key, the track owns no visibility value. */
export function sampleVisibilityTrack(
  { target, property, enabled, keys }: TimelineVisibilityTrack,
  seconds: number,
): TimelineVisibilitySample | undefined {
  const first = keys[0];
  if (!enabled || !first || !(seconds >= first.time_seconds)) return undefined;

  return {
    target,
    property,
    value: sampleSecondsTrack(keys, seconds, first.value, (key) => key.value),
  };
}
