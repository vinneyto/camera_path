import { Button } from "@camera-path/ui-kit";
import type { CompiledProjectTimeline } from "@camera-path/types/api";

export function SecondsTimelineTracks({
  timeline,
  onSeek,
}: {
  timeline: CompiledProjectTimeline;
  onSeek: (seconds: number) => void;
}) {
  const { camera_progress, orientation, depth_of_field } = timeline;
  const tracks = [
    camera_progress &&
      camera_progress !== "legacy" && {
        title: "Camera progress",
        disabled: camera_progress.enabled === false,
        keys: camera_progress.keys.map((key) => ({
          ...key,
          label: `${key.progress}`,
        })),
      },
    orientation &&
      orientation !== "legacy" && {
        title: "Camera orientation",
        keys: orientation.keys.map((key) => ({
          ...key,
          label: `Yaw ${key.orientation.yaw_deg ?? 0}° · Pitch ${key.orientation.pitch_deg ?? 0}° · Roll ${key.orientation.roll_deg ?? 0}°`,
        })),
      },
    depth_of_field &&
      depth_of_field !== "legacy" && {
        title: "Depth of field",
        keys: depth_of_field.keys.map((key) => ({
          ...key,
          label: `bokeh ${key.bokeh_scale ?? 6}`,
          note:
            key.focus?.kind === "scene_point"
              ? key.focus_position
                ? "Scene point"
                : "Missing target · center fallback"
              : "Center-weighted",
        })),
      },
    ...(timeline.visibility_tracks ?? []).map(({ target, keys, enabled }) => ({
      title: `Visibility · ${target.kind} ${target.id}`,
      disabled: enabled === false,
      keys: keys.map((key) => ({
        ...key,
        label: key.value ? "Show" : "Hide",
      })),
    })),
  ].filter((track) => !!track);
  if (!tracks.length) return null;

  return (
    <div className="max-h-36 space-y-1 overflow-y-auto border-t px-3 py-1.5 text-xs">
      {tracks.map(({ title, disabled, keys }) => (
        <section key={title} aria-label={`${title} track`}>
          <h3 className="font-medium">
            {title}
            {disabled && (
              <span className="ml-2 text-muted-foreground">Disabled</span>
            )}
          </h3>
          {keys.length ? (
            <ul className="flex flex-wrap gap-1" aria-label={`${title} keys`}>
              {keys.map((key) => (
                <li
                  className="flex items-center rounded-md border"
                  key={key.id}
                >
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => onSeek(key.time_seconds)}
                  >
                    {key.time_seconds} s · {key.label}
                  </Button>
                  {"note" in key && (
                    <span className="px-1 text-muted-foreground">
                      {key.note}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">No keys</p>
          )}
        </section>
      ))}
    </div>
  );
}
