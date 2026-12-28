import type {
  TimelinePresentationSample,
  TimelinePresentationTrack,
} from "@camera-path/types/timeline-presentation";
import { composeTimelinePresentation } from "./compose-timeline-presentation";
import { sampleSecondsTrack } from "./sample-seconds-track";

// Only the viewport frame owner samples. Disabled/empty tracks have no default
// contribution, even when another property is active on their target.
export function sampleTimelinePresentation(
  tracks: readonly TimelinePresentationTrack[],
  elapsedSeconds: number,
) {
  const samples: TimelinePresentationSample[] = [];
  const scalar = (a: number, b: number, t: number) => a + (b - a) * t;
  for (const track of tracks) {
    if (!track.enabled || track.keys.length === 0) continue;
    switch (track.property) {
      case "visible":
        samples.push({
          target: track.target,
          property: track.property,
          value: sampleSecondsTrack(
            track.keys,
            elapsedSeconds,
            track.keys[0].value,
            (key) => key.value,
          ),
        });
        break;
      case "worldOffset":
        samples.push({
          target: track.target,
          property: track.property,
          value: sampleSecondsTrack(
            track.keys,
            elapsedSeconds,
            track.keys[0].value,
            (key) => key.value,
            (a, b, t) => [
              scalar(a[0], b[0], t),
              scalar(a[1], b[1], t),
              scalar(a[2], b[2], t),
            ],
          ),
        });
        break;
      case "opacityFactor":
      case "radialSpreadMetres":
        samples.push({
          ...track,
          value: sampleSecondsTrack(
            track.keys,
            elapsedSeconds,
            track.keys[0].value,
            (key) => key.value,
            scalar,
          ),
        });
        break;
    }
  }
  return composeTimelinePresentation(samples);
}
