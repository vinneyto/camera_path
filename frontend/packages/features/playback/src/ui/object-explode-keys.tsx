"use client";

import type { ExplodeKeyframe } from "@camera-path/types/api";
import { Button } from "@camera-path/ui-kit";
import { useState } from "react";

export function ObjectExplodeKeys({
  keys,
  duration,
  pending,
}: {
  keys?: readonly ExplodeKeyframe[];
  duration: number;
  pending: boolean;
}) {
  const [rows, setRows] = useState<ExplodeKeyframe[]>(() =>
    keys
      ? [...keys]
      : [
          { id: crypto.randomUUID(), time_seconds: 0, spread_metres: 0 },
          { id: crypto.randomUUID(), time_seconds: duration, spread_metres: 1 },
        ],
  );

  return (
    <fieldset className="grid max-h-48 gap-2 overflow-y-auto">
      <legend>Spread keyframes</legend>
      {rows.map((key, index) => (
        <div key={key.id} className="flex flex-wrap items-end gap-1">
          <input name="key-id" type="hidden" value={key.id} />
          <label className="grid gap-1">
            Time (s)
            <input
              name={`time-${key.id}`}
              type="number"
              min={0}
              max={duration}
              step="any"
              required
              defaultValue={key.time_seconds}
              className="w-20 rounded border bg-background p-1"
            />
          </label>
          <label className="grid gap-1">
            Spread (m)
            <input
              name={`spread-${key.id}`}
              type="number"
              min={0}
              step="any"
              required
              defaultValue={key.spread_metres}
              className="w-20 rounded border bg-background p-1"
            />
          </label>
          <label className="grid gap-1">
            Interpolation
            <select
              name={`interpolation-${key.id}`}
              defaultValue={key.interpolation_to_next ?? "linear"}
              className="rounded border bg-background p-1"
            >
              <option value="linear">Linear</option>
              <option value="smoothstep">Smooth</option>
              <option value="hold">Hold</option>
            </select>
          </label>
          <Button
            aria-label={`Remove key ${index + 1}`}
            size="sm"
            type="button"
            variant="ghost"
            disabled={pending}
            onClick={() =>
              setRows((previous) => previous.filter((row) => row.id !== key.id))
            }
          >
            Remove
          </Button>
        </div>
      ))}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="w-fit"
        disabled={pending}
        onClick={() =>
          setRows((previous) => [
            ...previous,
            { id: crypto.randomUUID(), time_seconds: 0, spread_metres: 0 },
          ])
        }
      >
        Add key
      </Button>
    </fieldset>
  );
}
