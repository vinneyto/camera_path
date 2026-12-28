"use client";
import { Button, Input } from "@camera-path/ui-kit";
import type {
  SecondsOrientationKeyframe,
  SecondsOrientationTrack,
} from "@camera-path/types/api";
import type { Interpolation } from "@camera-path/types/project";
import { upsertSecondsKey } from "../model/upsert-seconds-key";
import {
  useSecondsKeyDraft,
  type SecondsKeySave,
} from "../model/use-seconds-key-draft";
import { SecondsKeyDraftStatus } from "./seconds-key-draft-status";

export function SecondsOrientationEditor({
  track,
  revision,
  duration,
  onChange,
  onSeek,
}: {
  track: SecondsOrientationTrack | "legacy";
  revision: number;
  duration: number;
  onChange: (
    track: SecondsOrientationTrack | "legacy",
    save?: SecondsKeySave,
  ) => void;
  onSeek: (seconds: number) => void;
}) {
  const keys = track === "legacy" ? undefined : track.keys;
  const draft = useSecondsKeyDraft(
    revision,
    keys,
    {
      time: "",
      yaw: "0",
      pitch: "0",
      roll: "0",
      interpolation: "smoothstep" as Interpolation,
    },
    ({ time_seconds, orientation, interpolation_to_next }) => ({
      time: String(time_seconds),
      yaw: String(orientation.yaw_deg ?? 0),
      pitch: String(orientation.pitch_deg ?? 0),
      roll: String(orientation.roll_deg ?? 0),
      interpolation: interpolation_to_next ?? "smoothstep",
    }),
  );
  const { values } = draft;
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
                  aria-pressed={draft.selectedId === key.id}
                  onClick={() => {
                    draft.select(key);
                    onSeek(key.time_seconds);
                  }}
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
        </>
      )}
      <SecondsKeyDraftStatus {...draft} />
      {(keys || draft.active) && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const save = draft.prepareSave();
            if (!save || track === "legacy") return;
            const key: SecondsOrientationKeyframe = {
              id: save.id,
              time_seconds: save.time,
              orientation: {
                yaw_deg: Number(values.yaw),
                pitch_deg: Number(values.pitch),
                roll_deg: Number(values.roll),
              },
              interpolation_to_next: values.interpolation,
            };
            onChange(
              { ...track, keys: upsertSecondsKey(track.keys, key) },
              save,
            );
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
              readOnly={draft.locked}
              value={values.time}
              onChange={(event) => draft.change("time", event.target.value)}
              onBlur={draft.confirmTime}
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
              readOnly={draft.locked}
              value={values.yaw}
              onChange={(event) => draft.change("yaw", event.target.value)}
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
              readOnly={draft.locked}
              value={values.pitch}
              onChange={(event) => draft.change("pitch", event.target.value)}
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
              readOnly={draft.locked}
              value={values.roll}
              onChange={(event) => draft.change("roll", event.target.value)}
              className="w-20"
            />
          </label>
          <label>
            Orientation interpolation
            <select
              aria-label="Orientation interpolation"
              name="interpolation"
              disabled={draft.locked}
              value={values.interpolation}
              onChange={(event) =>
                draft.change(
                  "interpolation",
                  event.target.value as Interpolation,
                )
              }
              className="block h-9 rounded-md border bg-background px-2"
            >
              <option value="linear">Linear</option>
              <option value="smoothstep">Smooth</option>
              <option value="hold">Hold</option>
            </select>
          </label>
          <Button size="sm" type="submit" disabled={!draft.canSave}>
            Save orientation key
          </Button>
        </form>
      )}
    </section>
  );
}
