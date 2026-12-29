"use client";
import { ChevronDown, ChevronUp, Pause, Play } from "lucide-react";

import { Button } from "@camera-path/ui-kit";
import styles from "./playback-timeline.module.css";

interface PlaybackControlsProps {
  duration: number;
  elapsed: number;
  expanded: boolean;
  playing: boolean;
  onSeek: (seconds: number) => void;
  onToggle: () => void;
  onToggleExpanded?: () => void;
}

export function PlaybackControls({
  duration,
  elapsed,
  expanded,
  playing,
  onSeek,
  onToggle,
  onToggleExpanded,
}: PlaybackControlsProps) {
  const disclosureLabel = expanded ? "Collapse timeline" : "Expand timeline";
  return (
    <div
      className={`${styles.axisGrid} ${styles.scrollAligned} h-10 items-center overflow-hidden`}
    >
      <Button
        aria-label={playing ? "Pause" : "Play"}
        className="shrink-0"
        onClick={onToggle}
        size="icon"
        variant="ghost"
      >
        {playing ? (
          <Pause className="size-3.5" />
        ) : (
          <Play className="size-3.5" />
        )}
      </Button>
      <input
        aria-label="Playback position"
        aria-valuetext={`${elapsed} seconds`}
        className={styles.scrubber}
        max={duration}
        min={0}
        onChange={(event) => onSeek(Number(event.target.value))}
        step="any"
        type="range"
        value={elapsed}
      />
      <span className="w-20 shrink-0 text-right font-mono text-[10px] whitespace-nowrap tabular-nums text-muted-foreground">
        {elapsed.toFixed(1)} / {duration.toFixed(1)} s
      </span>
      {onToggleExpanded && (
        <Button
          aria-expanded={expanded}
          aria-label={disclosureLabel}
          className="shrink-0"
          onClick={onToggleExpanded}
          size="icon"
          title={disclosureLabel}
          variant="ghost"
        >
          {expanded ? (
            <ChevronDown className="size-3.5" />
          ) : (
            <ChevronUp className="size-3.5" />
          )}
        </Button>
      )}
    </div>
  );
}
