"use client";

import { Button, Input } from "@camera-path/ui-kit";
import type { VisibilityKeyDraft } from "../model/build-visibility-track-replacement";

export function VisibilityTrackKeyRow({
  row,
  index,
  duration,
  onChange,
  onRemove,
}: {
  row: VisibilityKeyDraft;
  index: number;
  duration: number;
  onChange: (value: VisibilityKeyDraft) => void;
  onRemove: () => void;
}) {
  return (
    <li className="flex flex-wrap items-end gap-2">
      <label>
        Time (s)
        <Input
          className="w-24"
          aria-label={`Key ${index + 1} time (seconds)`}
          type="number"
          step="any"
          min="0"
          max={duration}
          required
          value={row.seconds}
          onChange={(event) =>
            onChange({ ...row, seconds: event.currentTarget.value })
          }
        />
      </label>
      <label className="grid gap-1">
        Value
        <select
          className="h-9 rounded-md border bg-background px-2"
          aria-label={`Key ${index + 1} visibility`}
          value={row.visible ? "show" : "hide"}
          onChange={(event) =>
            onChange({ ...row, visible: event.currentTarget.value === "show" })
          }
        >
          <option value="show">Show</option>
          <option value="hide">Hide</option>
        </select>
      </label>
      <Button
        type="button"
        size="sm"
        variant="outline"
        aria-label={`Remove key ${index + 1}`}
        onClick={onRemove}
      >
        Remove key
      </Button>
    </li>
  );
}
