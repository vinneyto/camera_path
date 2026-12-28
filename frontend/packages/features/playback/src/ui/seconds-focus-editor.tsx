"use client";
import { useScenePoints } from "@camera-path/api/resources";
import { Button, Input } from "@camera-path/ui-kit";
import type {
  CompiledSecondsDepthOfFieldTrack,
  SecondsDepthOfFieldKeyframe,
  SecondsDepthOfFieldTrack,
} from "@camera-path/types/api";
import { upsertSecondsKey } from "../model/upsert-seconds-key";
import {
  useSecondsKeyDraft,
  type SecondsKeySave,
} from "../model/use-seconds-key-draft";
import { SecondsKeyDraftStatus } from "./seconds-key-draft-status";

export function SecondsFocusEditor({
  track,
  revision,
  duration,
  onChange,
  onSeek,
}: {
  track: CompiledSecondsDepthOfFieldTrack | "legacy";
  revision: number;
  duration: number;
  onChange: (
    track: SecondsDepthOfFieldTrack | "legacy",
    save?: SecondsKeySave,
  ) => void;
  onSeek: (seconds: number) => void;
}) {
  const scenePoints = useScenePoints().data?.data ?? [];
  const keys: SecondsDepthOfFieldKeyframe[] | undefined =
    track === "legacy"
      ? undefined
      : track.keys.map(
          ({ id, time_seconds, focus, bokeh_scale, focus_range_scale }) => ({
            id,
            time_seconds,
            focus,
            bokeh_scale,
            focus_range_scale,
          }),
        );
  const draft = useSecondsKeyDraft(
    revision,
    keys,
    { time: "", range: "0.25", bokeh: "6", target: "keep" },
    (key) => ({
      time: String(key.time_seconds),
      range: String(key.focus_range_scale ?? 0.25),
      bokeh: String(key.bokeh_scale ?? 6),
      target: "keep",
    }),
  );
  const { values } = draft;
  const selectedPoint = scenePoints.find(({ id }) => id === values.target);
  const targetUnavailable =
    values.target !== "center" && values.target !== "keep" && !selectedPoint;
  return (
    <section aria-label="Seconds depth of field track" className="space-y-2">
      <h3 className="font-medium">Depth of field</h3>
      {track === "legacy" ? (
        <Button
          size="sm"
          variant="outline"
          onClick={() => onChange({ kind: "depth_of_field", keys: [] })}
        >
          Use seconds depth of field
        </Button>
      ) : (
        <>
          <Button
            size="sm"
            variant="outline"
            onClick={() => onChange("legacy")}
          >
            Restore legacy depth of field
          </Button>
          <ul className="flex flex-wrap gap-1" aria-label="Depth of field keys">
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
                      keys: (keys ?? []).filter((item) => item.id !== key.id),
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
            if (!save || !keys || targetUnavailable) return;
            const key: SecondsDepthOfFieldKeyframe = {
              id: save.id,
              time_seconds: save.time,
              focus: selectedPoint
                ? { kind: "scene_point", scene_point_id: selectedPoint.id }
                : values.target === "keep" && save.base?.focus
                  ? save.base.focus
                  : { kind: "center_weighted_9" },
              focus_range_scale: Number(values.range),
              bokeh_scale: Number(values.bokeh),
            };
            onChange(
              {
                kind: "depth_of_field",
                keys: upsertSecondsKey(keys, key),
              },
              save,
            );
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
              readOnly={draft.locked}
              value={values.time}
              onChange={(event) => draft.change("time", event.target.value)}
              onBlur={draft.confirmTime}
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
              readOnly={draft.locked}
              value={values.range}
              onChange={(event) => draft.change("range", event.target.value)}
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
              readOnly={draft.locked}
              value={values.bokeh}
              onChange={(event) => draft.change("bokeh", event.target.value)}
              className="w-20"
            />
          </label>
          <label>
            Focus target
            <select
              aria-label="Focus target"
              disabled={draft.locked}
              value={values.target}
              onChange={(event) => draft.change("target", event.target.value)}
              className="block h-9 rounded-md border bg-background px-2"
            >
              <option value="keep">
                Keep current target (new key: center)
              </option>
              <option value="center">Center-weighted</option>
              {targetUnavailable && (
                <option value={values.target} disabled>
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
          <Button
            size="sm"
            type="submit"
            disabled={!draft.canSave || targetUnavailable}
          >
            Save depth of field key
          </Button>
        </form>
      )}
    </section>
  );
}
