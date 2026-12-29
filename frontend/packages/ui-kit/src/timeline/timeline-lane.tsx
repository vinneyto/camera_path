"use client";
import type { KeyframeTrackDescriptor } from "@camera-path/types/timeline-track";
import { useContext } from "react";
import { KeyLaneTrack } from "./key-lane-track";
import { LegacyTimelinePlayback } from "./legacy-timeline-playback";
export function TimelineLane({
  track,
  error,
}: {
  track: KeyframeTrackDescriptor | null;
  error?: Error | null;
}) {
  const playback = useContext(LegacyTimelinePlayback);
  const seekableKeys =
    track && playback
      ? track.keyframes.flatMap((key) => {
          const seconds = playback.secondsAtProgress(key.pathPosition);
          return seconds === null ? [] : [{ key, seconds }];
        })
      : [];
  return (
    <>
      {track && playback && (
        <section
          aria-label={`${track.title} track`}
          className="border-b last:border-b-0"
        >
          <KeyLaneTrack
            seek={{
              className: playback.className,
              width: playback.width,
              onKey: (id) => {
                const target = seekableKeys.find(({ key }) => key.id === id);
                if (target) playback.onSeek(target.seconds);
              },
            }}
            track={{
              ...track,
              lineY: 12,
              keyframes: seekableKeys.map(({ key, seconds }) => ({
                ...key,
                pathPosition: playback.position(seconds),
                tooltip: `${Number(seconds.toFixed(3))} s · ${key.tooltip}`,
              })),
              renderMarker: () => (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute left-1/2 top-1/2 size-5 -translate-1/2"
                >
                  {track.renderMarker()}
                </span>
              ),
            }}
          />
        </section>
      )}
      {track && !playback && (
        <div className="border-b last:border-b-0">
          <KeyLaneTrack track={track} />
        </div>
      )}
      {error && (
        <p role="alert" className="px-2 text-xs text-destructive">
          {error.message}
        </p>
      )}
    </>
  );
}
