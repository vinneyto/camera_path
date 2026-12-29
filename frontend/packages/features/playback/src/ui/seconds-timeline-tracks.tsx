import { useLayoutEffect, useRef, useState } from "react";

import type { CompiledProjectTimeline } from "@camera-path/types/api";
import { KeyLaneTrack } from "@camera-path/ui-kit/timeline/key-lane-track";
import styles from "./playback-timeline.module.css";

export function SecondsTimelineTracks({
  timeline,
  duration,
  elapsed,
  onSeek,
}: {
  timeline: CompiledProjectTimeline;
  duration: number;
  elapsed: number;
  onSeek: (seconds: number) => void;
}) {
  const axis = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const { camera_progress, orientation, depth_of_field } = timeline;
  const visibilityTracks = timeline.visibility_tracks ?? [];
  const tracks = [
    camera_progress &&
      camera_progress !== "legacy" && {
        id: "seconds-camera-progress",
        title: "Camera progress",
        color: "var(--chart-speed)",
        disabled: camera_progress.enabled === false,
        keys: camera_progress.keys.map((key) => ({
          ...key,
          label: `${key.progress}`,
        })),
      },
    orientation &&
      orientation !== "legacy" && {
        id: "seconds-camera-orientation",
        title: "Camera orientation",
        color: "var(--chart-orientation)",
        keys: orientation.keys.map((key) => ({
          ...key,
          label: `Yaw ${key.orientation.yaw_deg ?? 0}° · Pitch ${key.orientation.pitch_deg ?? 0}° · Roll ${key.orientation.roll_deg ?? 0}°`,
        })),
      },
    depth_of_field &&
      depth_of_field !== "legacy" && {
        id: "seconds-depth-of-field",
        title: "Depth of field",
        color: "var(--chart-dof)",
        keys: depth_of_field.keys.map((key) => ({
          ...key,
          label: `Bokeh ${key.bokeh_scale ?? 6}`,
          note:
            key.focus?.kind === "scene_point"
              ? key.focus_position
                ? "Scene point"
                : "Missing target · center fallback"
              : "Center-weighted",
        })),
      },
    ...visibilityTracks.map(({ target, keys, enabled }, index) => ({
      id: `seconds-visibility-${target.kind}-${target.id}`,
      title:
        visibilityTracks.length === 1
          ? "Visibility"
          : `Visibility · ${target.kind === "group" ? "Group" : "Object"} ${index + 1}`,
      color: "var(--app-accent)",
      disabled: enabled === false,
      keys: keys.map((key) => ({
        ...key,
        label: key.value ? "Show" : "Hide",
      })),
    })),
  ].filter((track) => !!track);
  const hasTracks = tracks.length > 0;
  useLayoutEffect(() => {
    const node = axis.current;
    if (!node) return;
    const measure = () => setWidth(node.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasTracks]);
  if (!hasTracks) return null;

  const position = (seconds: number) =>
    duration > 0 ? Math.min(1, Math.max(0, seconds / duration)) : 0;
  return (
    <div
      className={`${styles.scrollAligned} max-h-36 overflow-y-auto border-t bg-card`}
    >
      <div className="relative">
        <div
          aria-hidden="true"
          className={`${styles.axisGrid} pointer-events-none absolute inset-0 z-20`}
        >
          <div className={`${styles.axis} relative`} ref={axis}>
            <span
              className="absolute inset-y-0 w-px bg-foreground/55"
              data-seconds-playhead
              style={{ left: `${position(elapsed) * 100}%` }}
            />
          </div>
        </div>
        {tracks.map(({ id, title, disabled, color, keys }) => (
          <section
            aria-label={`${title} track`}
            className="border-b last:border-b-0"
            key={id}
          >
            <KeyLaneTrack
              seek={{
                className: `${styles.axisGrid} ${styles.lane} py-1`,
                onKey: (id) => {
                  const key = keys.find((key) => key.id === id);
                  if (key) onSeek(key.time_seconds);
                },
                width,
              }}
              track={{
                id,
                title,
                color,
                summary: disabled
                  ? "Disabled"
                  : `${keys.length} ${keys.length === 1 ? "key" : "keys"}`,
                height: 24,
                lineY: 12,
                emptyState: "No keys",
                keyframes: keys.map((key) => {
                  const time = `${key.time_seconds} s`;
                  const detail = `${key.label}${"note" in key ? ` · ${key.note}` : ""}`;
                  return {
                    ariaLabel: `${title}: ${key.label} at ${time}${"note" in key ? ` · ${key.note}` : ""}`,
                    id: key.id,
                    pathPosition: position(key.time_seconds),
                    tooltip: `${time} · ${detail}`,
                  };
                }),
                renderMarker: () => (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute left-1/2 top-1/2 size-3 -translate-1/2 rotate-45 rounded-[2px] border-2 bg-card shadow-sm"
                    style={{ borderColor: color }}
                  />
                ),
              }}
            />
          </section>
        ))}
      </div>
    </div>
  );
}
