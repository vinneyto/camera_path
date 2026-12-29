"use client";

import { type ReactNode, useState } from "react";

import type { TimelineKeyframe } from "@camera-path/types/timeline-track";
import { graphLeft } from "@camera-path/ui-kit/timeline/graph-layout";

interface PositionedTimelineKeyframe extends TimelineKeyframe {
  top: number;
  stem?: number;
}

interface KeyframeTimelineProps {
  keyframes: PositionedTimelineKeyframe[];
  renderMarker: () => ReactNode;
  onSeekKey?: (key: TimelineKeyframe) => void;
}

export function KeyframeTimeline({
  keyframes,
  renderMarker,
  onSeekKey,
}: KeyframeTimelineProps) {
  const [selectedKeyframeId, setSelectedKeyframeId] = useState<string | null>(
    null,
  );

  return (
    <>
      {keyframes.map((keyframe) => (
        <button
          aria-label={keyframe.ariaLabel}
          aria-pressed={
            onSeekKey ? undefined : selectedKeyframeId === keyframe.id
          }
          className={
            onSeekKey
              ? "group absolute z-30 size-6 -translate-x-1/2 -translate-y-1/2 cursor-pointer rounded-sm outline-none focus-visible:z-40 focus-visible:ring-2 focus-visible:ring-ring hover:z-40"
              : "group absolute z-30 size-5 -translate-x-1/2 -translate-y-1/2 rounded-sm outline-none aria-pressed:ring-2 aria-pressed:ring-ring"
          }
          data-keyframe-id={keyframe.id}
          key={keyframe.id}
          onClick={() => {
            if (onSeekKey) onSeekKey(keyframe);
            else setSelectedKeyframeId(keyframe.id);
          }}
          onPointerDown={(event) => event.stopPropagation()}
          style={{
            left: onSeekKey
              ? `${keyframe.pathPosition * 100}%`
              : graphLeft(keyframe.pathPosition),
            top: keyframe.top,
          }}
          type="button"
        >
          {!!keyframe.stem && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute bottom-1/2 left-1/2 w-px bg-current opacity-30"
              style={{ height: keyframe.stem }}
            />
          )}
          {renderMarker()}
          <span
            aria-hidden="true"
            className={`pointer-events-none absolute z-40 w-max max-w-48 rounded-md border bg-popover px-2 py-1 text-[9px] font-semibold text-popover-foreground opacity-0 shadow-lg transition-opacity group-focus-visible:opacity-100 group-hover:opacity-100 ${onSeekKey ? `top-1/2 -translate-y-1/2 ${keyframe.pathPosition > 0.6 ? "right-[calc(100%+4px)]" : "left-[calc(100%+4px)]"}` : "bottom-[calc(100%+4px)] left-1/2 -translate-x-1/2"}`}
          >
            {keyframe.tooltip}
          </span>
        </button>
      ))}
    </>
  );
}
