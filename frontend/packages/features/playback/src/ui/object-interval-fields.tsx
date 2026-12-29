"use client";

import type { DropInTrack, FadeInTrack } from "@camera-path/types/api";

const axes = ["X", "Y", "Z"] as const;

export function ObjectIntervalFields({
  kind,
  track,
  duration,
}: {
  kind: "fade_in" | "drop_in";
  track?: FadeInTrack | DropInTrack;
  duration: number;
}) {
  const drop = track?.kind === "drop_in" ? track : undefined;
  const timeClass = "w-20 rounded border bg-background p-1";
  return (
    <>
      <label className="grid gap-1">
        Start (s)
        <input
          className={timeClass}
          name="start"
          type="number"
          step="any"
          min={0}
          max={duration}
          required
          defaultValue={track?.start_seconds ?? 0}
        />
      </label>
      <label className="grid gap-1">
        Duration (s)
        <input
          className={timeClass}
          name="duration"
          type="number"
          step="any"
          min={0}
          max={duration}
          required
          defaultValue={track?.duration_seconds ?? Math.min(1, duration)}
        />
      </label>
      {kind === "drop_in" && (
        <>
          <label className="grid gap-1">
            Distance (m)
            <input
              className={timeClass}
              name="distance"
              type="number"
              min={0}
              step="any"
              required
              defaultValue={drop?.distance_metres ?? 1}
            />
          </label>
          <fieldset className="flex gap-1">
            <legend>Direction</legend>
            {axes.map((axis, index) => (
              <label key={axis} className="grid gap-1">
                {axis}
                <input
                  className="w-14 rounded border bg-background p-1"
                  name={axis}
                  type="number"
                  step="any"
                  required
                  defaultValue={
                    drop?.direction?.[index] ?? Number(axis === "Y")
                  }
                />
              </label>
            ))}
          </fieldset>
        </>
      )}
    </>
  );
}
