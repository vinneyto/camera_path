"use client";
import { Button, Input } from "@camera-path/ui-kit";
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
        {keys.map((key) => (
          <li className="flex items-center rounded-md border" key={key.id}>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onSeek(key.time_seconds)}
            >
              {key.time_seconds} s · bokeh {key.bokeh_scale ?? 6}
            </Button>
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
          const fields = new FormData(event.currentTarget);
          const time_seconds = Number(fields.get("time"));
          const key: SecondsDepthOfFieldKeyframe = {
            id: crypto.randomUUID(),
            time_seconds,
            focus: keys.find((key) => key.time_seconds === time_seconds)
              ?.focus ?? { kind: "center_weighted_9" },
            focus_range_scale: Number(fields.get("focus_range")),
            bokeh_scale: Number(fields.get("bokeh")),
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
            defaultValue="0.25"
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
            defaultValue="6"
            className="w-20"
          />
        </label>
        <Button size="sm" type="submit">
          Save depth of field key
        </Button>
      </form>
    </section>
  );
}
