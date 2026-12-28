"use client";
import { Button, Input } from "@camera-path/ui-kit";
import type {
  SecondsOrientationKeyframe,
  SecondsOrientationTrack,
} from "@camera-path/types/api";
import type { Interpolation } from "@camera-path/types/project";
import { upsertSecondsKey } from "../model/upsert-seconds-key";

export function SecondsOrientationEditor({
  track,
  duration,
  onChange,
  onSeek,
}: {
  track: SecondsOrientationTrack | "legacy";
  duration: number;
  onChange: (track: SecondsOrientationTrack | "legacy") => void;
  onSeek: (seconds: number) => void;
}) {
  return (
    <section aria-label="Seconds orientation track" className="space-y-2">
      <h3 className="font-medium">Orientation</h3>
      {track === "legacy" ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => onChange({ kind: "camera_orientation", keys: [] })}
        >
          Use seconds orientation
        </Button>
      ) : (
        <>
          <Button
            size="sm"
            variant="outline"
            onClick={() => onChange("legacy")}
          >
            Restore legacy orientation
          </Button>
          <ul className="flex flex-wrap gap-1" aria-label="Orientation keys">
            {track.keys.map((key) => (
              <li className="flex items-center rounded-md border" key={key.id}>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => onSeek(key.time_seconds)}
                >
                  {key.time_seconds} s · {key.orientation.yaw_deg ?? 0}° yaw
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove orientation key at ${key.time_seconds} seconds`}
                  onClick={() =>
                    onChange({
                      ...track,
                      keys: track.keys.filter((item) => item.id !== key.id),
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
              const key: SecondsOrientationKeyframe = {
                id: crypto.randomUUID(),
                time_seconds: Number(fields.get("time")),
                orientation: {
                  yaw_deg: Number(fields.get("yaw")),
                  pitch_deg: Number(fields.get("pitch")),
                  roll_deg: Number(fields.get("roll")),
                },
                interpolation_to_next: fields.get(
                  "interpolation",
                ) as Interpolation,
              };
              onChange({ ...track, keys: upsertSecondsKey(track.keys, key) });
            }}
          >
            <label>
              Orientation time (s)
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
              Yaw (°)
              <Input
                name="yaw"
                type="number"
                step="any"
                required
                defaultValue="0"
                className="w-20"
              />
            </label>
            <label>
              Pitch (°)
              <Input
                name="pitch"
                type="number"
                step="any"
                required
                defaultValue="0"
                className="w-20"
              />
            </label>
            <label>
              Roll (°)
              <Input
                name="roll"
                type="number"
                step="any"
                required
                defaultValue="0"
                className="w-20"
              />
            </label>
            <label>
              Orientation interpolation
              <select
                aria-label="Orientation interpolation"
                name="interpolation"
                defaultValue="smoothstep"
                className="block h-9 rounded-md border bg-background px-2"
              >
                <option value="linear">Linear</option>
                <option value="smoothstep">Smooth</option>
                <option value="hold">Hold</option>
              </select>
            </label>
            <Button size="sm" type="submit">
              Save orientation key
            </Button>
          </form>
        </>
      )}
    </section>
  );
}
