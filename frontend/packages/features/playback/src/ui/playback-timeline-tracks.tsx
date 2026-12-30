import {
  type PointerEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import { getProjectClock } from "@camera-path/trajectory-math";
import type { PlaybackTrajectory } from "@camera-path/types/timeline-views";
import { KeyLaneTrack } from "@camera-path/ui-kit/timeline/key-lane-track";
import { LegacyTimelinePlayback } from "@camera-path/ui-kit/timeline/legacy-timeline-playback";
import styles from "./playback-timeline.module.css";

export function PlaybackTimelineTracks({
  trajectory,
  implicitProgress,
  elapsed,
  onSeek,
  readOnly,
  children,
}: {
  trajectory: PlaybackTrajectory;
  implicitProgress: boolean;
  elapsed: number;
  onSeek: (seconds: number) => void;
  readOnly: boolean;
  children: ReactNode;
}) {
  const axis = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const { timeline } = trajectory;
  const { duration, seekableSecondsAtLegacyProgress } =
    getProjectClock(trajectory);
  const { camera_progress, aim, orientation, depth_of_field } = timeline ?? {};
  const visibilityTracks = timeline?.visibility_tracks ?? [];
  const tracks = [
    timeline?.camera_position && {
      id: "native-camera-position",
      title: "Camera Position",
      color: "var(--chart-speed)",
      disabled: false,
      keys: timeline.camera_position.keys.map((key) => ({
        ...key,
        label:
          key.value.kind === "world"
            ? key.value.position.join(", ")
            : `${key.value.trajectory_id} · u=${key.value.u}`,
      })),
    },
    timeline?.camera_orientation && {
      id: "native-camera-orientation",
      title: "Camera Orientation",
      color: "var(--chart-orientation)",
      disabled: false,
      keys: timeline.camera_orientation.keys.map((key) => ({
        ...key,
        label:
          key.value.kind === "trajectory"
            ? `${key.value.trajectory_id} · u=${key.value.u}`
            : key.value.kind === "look_at"
              ? `Look at ${key.value.target.join(", ")}`
              : "Quaternion",
      })),
    },
    timeline?.camera_fov && {
      id: "native-camera-fov",
      title: "Camera FOV",
      color: "var(--chart-dof)",
      disabled: false,
      keys: timeline.camera_fov.keys.map((key) => ({
        ...key,
        label: `${key.fov_degrees}°`,
      })),
    },
    !timeline?.camera_position &&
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
    !timeline?.camera_orientation &&
      aim &&
      aim !== "legacy" && {
        id: "seconds-camera-aim",
        title: "Camera Aim",
        color: "var(--chart-orientation)",
        disabled: false,
        keys: aim.keys.map((key) => ({
          ...key,
          label:
            key.aim.kind === "follow_path"
              ? key.aim.direction === "backward"
                ? "Follow backward"
                : "Follow forward"
              : key.target_position
                ? "Look at scene point"
                : "Missing scene point",
        })),
      },
    !timeline?.camera_orientation &&
      orientation &&
      orientation !== "legacy" && {
        id: "seconds-camera-orientation",
        title: "Camera orientation",
        color: "var(--chart-orientation)",
        disabled: false,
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
        disabled: false,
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
    ...(timeline?.explode_tracks ?? []).map((track) => ({
      id: `explode-${track.target.id}`,
      title: "Explode",
      color: "var(--chart-orientation)",
      disabled: track.enabled === false,
      keys: track.keys.map((key) => ({
        ...key,
        label: `${key.spread_metres} m spread`,
      })),
    })),
    ...(timeline?.drop_in_tracks ?? []).map((track) => ({
      id: `drop-in-${track.target.id}`,
      title: "Drop-in",
      color: "var(--chart-speed)",
      disabled: track.enabled === false,
      keys: [
        {
          id: "start",
          time_seconds: track.start_seconds,
          label: `${track.distance_metres} m offset`,
        },
        {
          id: "end",
          time_seconds: Math.min(
            duration,
            track.start_seconds + track.duration_seconds,
          ),
          label: "Saved position",
        },
      ],
    })),
    ...(timeline?.fade_in_tracks ?? []).map((track) => ({
      id: `fade-in-${track.target.id}`,
      title: "Fade-in",
      color: "var(--app-accent)",
      disabled: track.enabled === false,
      keys: [
        {
          id: "start",
          time_seconds: track.start_seconds,
          label: "Transparent",
        },
        {
          id: "end",
          time_seconds: Math.min(
            duration,
            track.start_seconds + track.duration_seconds,
          ),
          label: "Authored opacity",
        },
      ],
    })),
    ...(timeline?.fade_out_tracks ?? []).map((track) => ({
      id: `fade-out-${track.target.kind}-${track.target.id}`,
      title: "Fade-out",
      color: "var(--app-accent)",
      disabled: track.enabled === false,
      keys: [
        {
          id: "start",
          time_seconds: track.start_seconds,
          label: "Authored opacity",
        },
        {
          id: "end",
          time_seconds: Math.min(
            duration,
            track.start_seconds + track.duration_seconds,
          ),
          label: "Transparent",
        },
      ],
    })),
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
  useLayoutEffect(() => {
    const node = axis.current;
    if (!node) return;
    const measure = () => setWidth(node.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const position = (seconds: number) =>
    duration > 0 ? Math.min(1, Math.max(0, seconds / duration)) : 0;
  const seek = {
    className: `${styles.axisGrid} ${styles.lane} py-1`,
    width,
  };
  const scrub = (clientX: number) => {
    const bounds = axis.current?.getBoundingClientRect();
    if (bounds?.width)
      onSeek(((clientX - bounds.left) / bounds.width) * duration);
  };
  const startScrub = (event: PointerEvent<HTMLDivElement>) => {
    // Touch scrolling stays native, and actual markers own their activation.
    if (
      event.pointerType === "touch" ||
      event.button !== 0 ||
      (event.target as Element).closest("button")
    )
      return;
    const bounds = axis.current?.getBoundingClientRect();
    if (!bounds || event.clientX < bounds.left || event.clientX > bounds.right)
      return;
    event.currentTarget.setPointerCapture(event.pointerId);
    scrub(event.clientX);
  };
  return (
    <div
      aria-label="Trajectory keyframe timelines"
      className={`${styles.scrollAligned} max-h-36 overflow-y-auto border-t bg-card outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring`}
      onKeyDown={(event) => {
        if (
          event.target !== event.currentTarget ||
          (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
        )
          return;
        event.preventDefault();
        onSeek(
          elapsed + (event.key === "ArrowLeft" ? -duration : duration) / 100,
        );
      }}
      onPointerDown={startScrub}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          scrub(event.clientX);
      }}
      role="group"
      tabIndex={0}
    >
      {readOnly && (
        <p className="px-3 pt-1 text-[10px] text-muted-foreground">
          Read-only comparison
        </p>
      )}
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
        {implicitProgress && !timeline?.camera_position && (
          <section
            aria-label="Camera progress track"
            className="border-b last:border-b-0"
          >
            <KeyLaneTrack
              seek={{ ...seek, onKey: () => {} }}
              track={{
                id: "legacy-camera-progress",
                title: "Camera progress",
                color: "var(--chart-speed)",
                height: 24,
                lineY: 12,
                keyframes: [],
                renderMarker: () => null,
                summary: "Follows route",
                emptyState: null,
              }}
            />
          </section>
        )}
        {tracks.map(({ id, title, disabled, color, keys }) => (
          <section
            aria-label={`${title} track`}
            className="border-b last:border-b-0"
            key={id}
          >
            <KeyLaneTrack
              seek={{
                ...seek,
                onKey: (id) => {
                  const key = keys.find((key) => key.id === id);
                  if (key) onSeek(key.time_seconds);
                },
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
        <LegacyTimelinePlayback.Provider
          value={{
            ...seek,
            secondsAtProgress: seekableSecondsAtLegacyProgress,
            position,
            onSeek,
          }}
        >
          {children}
        </LegacyTimelinePlayback.Provider>
      </div>
    </div>
  );
}
