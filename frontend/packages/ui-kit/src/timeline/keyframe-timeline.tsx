"use client";

import { type ReactNode, useState } from "react";

import type { TimelineKeyframe } from "@camera-path/types/timeline-track";
import { graphLeft } from "@camera-path/ui-kit/timeline/graph-layout";

interface PositionedTimelineKeyframe extends TimelineKeyframe {
  top: number;
}

interface KeyframeTimelineProps {
  keyframes: PositionedTimelineKeyframe[];
  renderMarker: () => ReactNode;
}

export function KeyframeTimeline({
  keyframes,
  renderMarker,
}: KeyframeTimelineProps) {
  const [selectedKeyframeId, setSelectedKeyframeId] = useState<string | null>(
    null,
  );

  return (
    <>
      {keyframes.map((keyframe) => (
        <button
          aria-label={keyframe.ariaLabel}
          aria-pressed={selectedKeyframeId === keyframe.id}
          className="group absolute z-30 size-5 -translate-x-1/2 -translate-y-1/2 rounded-sm outline-none aria-pressed:ring-2 aria-pressed:ring-ring"
          data-keyframe-id={keyframe.id}
          key={keyframe.id}
          onClick={() => setSelectedKeyframeId(keyframe.id)}
          onPointerDown={(event) => event.stopPropagation()}
          style={{ left: graphLeft(keyframe.pathPosition), top: keyframe.top }}
          type="button"
        >
          {renderMarker()}
          <span className="pointer-events-none absolute bottom-[calc(100%+4px)] left-1/2 z-40 w-max max-w-48 -translate-x-1/2 rounded-md border bg-popover px-2 py-1 text-[9px] font-semibold text-popover-foreground opacity-0 shadow-lg transition-opacity group-focus-visible:opacity-100 group-hover:opacity-100">
            {keyframe.tooltip}
          </span>
        </button>
      ))}
    </>
  );
}
