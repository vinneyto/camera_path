"use client";
import { Button, Input } from "@camera-path/ui-kit";
import type {
  CameraProgressKeyframe,
  CameraProgressTrack,
} from "@camera-path/types/api";
import type { Interpolation } from "@camera-path/types/project";
import { upsertSecondsKey } from "../model/upsert-seconds-key";
import {
  useSecondsKeyDraft,
  type SecondsKeySave,
} from "../model/use-seconds-key-draft";
import { SecondsKeyDraftStatus } from "./seconds-key-draft-status";

export function CameraProgressEditor({
  track,
  revision,
  duration,
  onChange,
  onSeek,
}: {
  track: CameraProgressTrack | "legacy" | null;
  revision: number;
  duration: number;
  onChange: (
    track: CameraProgressTrack | "legacy" | null,
    save?: SecondsKeySave,
  ) => void;
  onSeek: (seconds: number) => void;
}) {
  const authored = track && track !== "legacy" ? track : null;
  const draft = useSecondsKeyDraft(
    revision,
    authored?.keys,
    { time: "", progress: "", interpolation: "linear" as Interpolation },
    ({ time_seconds, progress, interpolation_to_next }) => ({
      time: String(time_seconds),
      progress: String(progress),
      interpolation: interpolation_to_next ?? "linear",
    }),
  );
  const { values } = draft;
  return (
    <section aria-label="Camera progress track" className="space-y-2">
      <h3 className="font-medium">Camera progress</h3>
      <div className="flex flex-wrap gap-1">
        {!authored && (
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              onChange({
                kind: "camera_progress",
                enabled: true,
                keys: [
                  { id: crypto.randomUUID(), time_seconds: 0, progress: 0 },
                  {
                    id: crypto.randomUUID(),
                    time_seconds: duration,
                    progress: 1,
                  },
                ],
              })
            }
          >
            Add camera progress
          </Button>
        )}
        {authored && (
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              onChange({ ...authored, enabled: authored.enabled === false })
            }
          >
            {authored.enabled === false
              ? "Enable camera progress"
              : "Disable camera progress"}
          </Button>
        )}
        {track !== null && (
          <Button size="sm" variant="outline" onClick={() => onChange(null)}>
            Remove camera progress
          </Button>
        )}
        {track !== "legacy" && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => onChange("legacy")}
          >
            Restore legacy motion
          </Button>
        )}
      </div>
      {!authored ? (
        <p>
          {track === null
            ? "No camera motion track."
            : "Using the saved legacy speed curve, when a route exists."}
        </p>
      ) : (
        <ul className="flex flex-wrap gap-1" aria-label="Camera progress keys">
          {authored.keys.map((key) => (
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
                {key.time_seconds} s · {key.progress}
              </Button>
              {authored.keys.length > 1 && (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove camera progress key at ${key.time_seconds} seconds`}
                  onClick={() =>
                    onChange({
                      ...authored,
                      keys: authored.keys.filter((item) => item.id !== key.id),
                    })
                  }
                >
                  ×
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <SecondsKeyDraftStatus {...draft} />
      {(authored || draft.active) && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const save = draft.prepareSave();
            if (!save || !authored) return;
            const key: CameraProgressKeyframe = {
              id: save.id,
              time_seconds: save.time,
              progress: Number(values.progress),
              interpolation_to_next: values.interpolation,
            };
            onChange(
              {
                ...authored,
                keys: upsertSecondsKey(authored.keys, key),
              },
              save,
            );
          }}
        >
          <label>
            Time (s)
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
            Progress (0–1)
            <Input
              name="progress"
              type="number"
              min="0"
              max="1"
              step="any"
              required
              readOnly={draft.locked}
              value={values.progress}
              onChange={(event) => draft.change("progress", event.target.value)}
              className="w-20"
            />
          </label>
          <label>
            Interpolation
            <select
              aria-label="Interpolation"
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
            Save progress key
          </Button>
        </form>
      )}
    </section>
  );
}
