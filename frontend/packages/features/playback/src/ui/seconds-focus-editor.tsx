"use client";
import { useScenePoints } from "@camera-path/api/resources";
import { Button, Input } from "@camera-path/ui-kit";
import { useState } from "react";
import type {
  CompiledSecondsDepthOfFieldTrack,
  SecondsDepthOfFieldKeyframe,
  SecondsDepthOfFieldTrack,
} from "@camera-path/types/api";
import { upsertSecondsKey } from "../model/upsert-seconds-key";

export function SecondsFocusEditor({
  track,
  duration,
  onChange,
  onSeek,
}: {
  track: CompiledSecondsDepthOfFieldTrack | "legacy";
  duration: number;
  onChange: (track: SecondsDepthOfFieldTrack | "legacy") => void;
  onSeek: (seconds: number) => void;
}) {
  const scenePoints = useScenePoints().data?.data ?? [];
  const [draft, setDraft] = useState({
    time: "",
    range: "0.25",
    bokeh: "6",
    target: "keep",
  });
  const selectedPoint = scenePoints.find(({ id }) => id === draft.target);
  const targetUnavailable =
    draft.target !== "center" && draft.target !== "keep" && !selectedPoint;
  if (track === "legacy")
    return (
      <section aria-label="Seconds depth of field track" className="space-y-2">
        <h3 className="font-medium">Depth of field</h3>
        <Button
          size="sm"
          variant="outline"
          onClick={() => onChange({ kind: "depth_of_field", keys: [] })}
        >
          Use seconds depth of field
        </Button>
      </section>
    );
  const keys: SecondsDepthOfFieldKeyframe[] = track.keys.map(
    ({ id, time_seconds, focus, bokeh_scale, focus_range_scale }) => ({
      id,
      time_seconds,
      focus,
      bokeh_scale,
      focus_range_scale,
    }),
  );
  return (
    <section aria-label="Seconds depth of field track" className="space-y-2">
      <h3 className="font-medium">Depth of field</h3>
      <Button size="sm" variant="outline" onClick={() => onChange("legacy")}>
        Restore legacy depth of field
      </Button>
      <ul className="flex flex-wrap gap-1" aria-label="Depth of field keys">
        {track.keys.map((key) => (
          <li className="flex items-center rounded-md border" key={key.id}>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setDraft({
                  time: String(key.time_seconds),
                  range: String(key.focus_range_scale ?? 0.25),
                  bokeh: String(key.bokeh_scale ?? 6),
                  target: "keep",
                });
                onSeek(key.time_seconds);
              }}
            >
              {key.time_seconds} s · bokeh {key.bokeh_scale ?? 6}
            </Button>
            <span className="px-1 text-muted-foreground">
              {key.focus?.kind === "scene_point"
                ? !key.focus_position
                  ? "Missing target · center fallback"
                  : (scenePoints.find(
                      ({ id }) =>
                        key.focus?.kind === "scene_point" &&
                        id === key.focus.scene_point_id,
                    )?.label ?? "Scene point")
                : "Center-weighted"}
            </span>
            <Button
              size="sm"
              variant="ghost"
              aria-label={`Remove depth of field key at ${key.time_seconds} seconds`}
              onClick={() =>
                onChange({
                  kind: "depth_of_field",
                  keys: keys.filter((item) => item.id !== key.id),
                })
              }
            >
              ×
            </Button>
          </li>
        ))}
      </ul>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const time_seconds = Number(draft.time);
          const existing = keys.find(
            (key) => key.time_seconds === time_seconds,
          );
          if (targetUnavailable) return;
          const key: SecondsDepthOfFieldKeyframe = {
            id: existing?.id ?? crypto.randomUUID(),
            time_seconds,
            focus: selectedPoint
              ? { kind: "scene_point", scene_point_id: selectedPoint.id }
              : draft.target === "keep" && existing?.focus
                ? existing.focus
                : { kind: "center_weighted_9" },
            focus_range_scale: Number(draft.range),
            bokeh_scale: Number(draft.bokeh),
          };
          onChange({
            kind: "depth_of_field",
            keys: upsertSecondsKey(keys, key),
          });
        }}
      >
        <label>
          Focus time (s)
          <Input
            name="time"
            type="number"
            min="0"
            max={duration}
            step="any"
            required
            value={draft.time}
            onChange={(event) =>
              setDraft({ ...draft, time: event.target.value })
            }
            className="w-20"
          />
        </label>
        <label>
          Focus range
          <Input
            name="focus_range"
            type="number"
            min="0.000001"
            step="any"
            required
            value={draft.range}
            onChange={(event) =>
              setDraft({ ...draft, range: event.target.value })
            }
            className="w-20"
          />
        </label>
        <label>
          Bokeh
          <Input
            name="bokeh"
            type="number"
            min="0"
            step="any"
            required
            value={draft.bokeh}
            onChange={(event) =>
              setDraft({ ...draft, bokeh: event.target.value })
            }
            className="w-20"
          />
        </label>
        <label>
          Focus target
          <select
            aria-label="Focus target"
            value={draft.target}
            onChange={(event) =>
              setDraft({ ...draft, target: event.target.value })
            }
            className="block h-9 rounded-md border bg-background px-2"
          >
            <option value="keep">Keep current target (new key: center)</option>
            <option value="center">Center-weighted</option>
            {targetUnavailable && (
              <option value={draft.target} disabled>
                Selected point unavailable
              </option>
            )}
            {scenePoints.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <Button size="sm" type="submit" disabled={targetUnavailable}>
          Save depth of field key
        </Button>
      </form>
    </section>
  );
}
