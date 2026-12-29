import type { KeyframeTrackDescriptor } from "@camera-path/types/timeline-track";
import {
  GRAPH_WIDTH,
  PLOT_LEFT,
  PLOT_RIGHT,
} from "@camera-path/ui-kit/timeline/graph-layout";
import { KeyframeTimeline } from "@camera-path/ui-kit/timeline/keyframe-timeline";
import { TimelineTrackHeader } from "@camera-path/ui-kit/timeline/timeline-track-header";
import { PLAYBACK_KEY_SIZE, spacePlaybackKeys } from "./space-playback-keys";

interface KeyLaneTrackProps {
  track: KeyframeTrackDescriptor;
  seek?: {
    className: string;
    onKey: (id: string) => void;
    width: number;
  };
}

export function KeyLaneTrack({ track, seek }: KeyLaneTrackProps) {
  const keys = seek
    ? track.keyframes.toSorted(
        (a, b) =>
          a.pathPosition - b.pathPosition ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
    : track.keyframes;
  const width = seek?.width ?? 0;
  const xs = width > 0 ? keys.map((key) => key.pathPosition * width) : [];
  const centers = spacePlaybackKeys(xs, width);
  const positioned = keys.map((key, index) => {
    const top = track.lineY;
    if (width <= 0) return { ...key, top };
    const x = centers[index];
    // Narrow only the hit areas that can't fit side by side. Keep the glyph
    // a consistent size and keep every key in the tab order even at high density.
    const hitWidth = Math.max(
      1,
      Math.min(
        PLAYBACK_KEY_SIZE,
        x - (centers[index - 1] ?? -Infinity),
        (centers[index + 1] ?? Infinity) - x,
      ),
    );
    return {
      ...key,
      top,
      visualPosition: x === xs[index] ? undefined : x / width,
      hitWidth,
    };
  });
  const { height } = track;
  const start = seek ? 0 : PLOT_LEFT;
  const end = seek ? GRAPH_WIDTH : PLOT_RIGHT;
  return (
    <div
      className={seek?.className ?? "min-h-0 px-2 py-1"}
      data-plot-left={start}
      data-timeline-track={track.id}
    >
      <TimelineTrackHeader summary={track.summary} title={track.title} />
      <div className={seek ? "relative" : "relative w-full"} style={{ height }}>
        <svg
          aria-label={track.title}
          className="absolute inset-0 h-full w-full overflow-visible"
          preserveAspectRatio="none"
          viewBox={`0 0 ${GRAPH_WIDTH} ${height}`}
        >
          <line
            stroke={track.color}
            strokeWidth="1.5"
            vectorEffect="non-scaling-stroke"
            x1={start}
            x2={end}
            y1={track.lineY}
            y2={track.lineY}
          />
        </svg>
        <KeyframeTimeline
          keyframes={positioned}
          onSeekKey={seek && ((key) => seek.onKey(key.id))}
          renderMarker={track.renderMarker}
        />
        {track.keyframes.length === 0 && track.emptyState && (
          <p
            className="absolute -translate-y-1/2 text-[8px] text-muted-foreground"
            style={{
              left: `${(start / GRAPH_WIDTH) * 100}%`,
              top: track.lineY,
            }}
          >
            {track.emptyState}
          </p>
        )}
      </div>
    </div>
  );
}
