import type { KeyframeTrackDescriptor } from "@camera-path/types/timeline-track";
import {
  GRAPH_WIDTH,
  PLOT_LEFT,
  PLOT_RIGHT,
} from "@camera-path/ui-kit/timeline/graph-layout";
import { KeyframeTimeline } from "@camera-path/ui-kit/timeline/keyframe-timeline";
import { TimelineTrackHeader } from "@camera-path/ui-kit/timeline/timeline-track-header";

interface KeyLaneTrackProps {
  track: KeyframeTrackDescriptor;
  seek?: {
    className: string;
    onKey: (id: string) => void;
    width: number;
  };
}

export function KeyLaneTrack({ track, seek }: KeyLaneTrackProps) {
  // Match the native button's 24px hit box. Stagger colliding targets without
  // shifting their time coordinates or turning adjacent keys into one action.
  const markerSize = 24;
  const lastXByRow: number[] = [];
  const keys = seek
    ? track.keyframes.toSorted((a, b) => a.pathPosition - b.pathPosition)
    : track.keyframes;
  const positioned = keys.map((key) => {
    if (!seek) return { ...key, top: track.lineY };
    const x = key.pathPosition * seek.width;
    const freeRow = lastXByRow.findIndex((last) => x - last >= markerSize);
    const row = freeRow === -1 ? lastXByRow.length : freeRow;
    lastXByRow[row] = x;
    const stem = row * markerSize;
    return { ...key, top: track.lineY + stem, stem };
  });
  const height = track.height + Math.max(0, lastXByRow.length - 1) * markerSize;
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
