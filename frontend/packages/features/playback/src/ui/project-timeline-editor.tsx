"use client";
import { usePatchProjectTimeline } from "@camera-path/actions";
import type { CompiledTrajectory } from "@camera-path/types/trajectory";
import type { ProjectTimelinePatch } from "@camera-path/types/api";
import { Button, Input } from "@camera-path/ui-kit";
import { CameraProgressEditor } from "./camera-progress-editor";
import { SecondsFocusEditor } from "./seconds-focus-editor";
import { SecondsOrientationEditor } from "./seconds-orientation-editor";
import type { SecondsKeySave } from "../model/use-seconds-key-draft";

export function ProjectTimelineEditor({
  trajectory,
  duration,
  onSeek,
}: {
  trajectory: CompiledTrajectory;
  duration: number;
  onSeek: (seconds: number) => void;
}) {
  const mutation = usePatchProjectTimeline();
  const authored = trajectory.timeline;
  const patch = (value: ProjectTimelinePatch, draft?: SecondsKeySave) =>
    mutation.mutate(
      { revision: draft?.revision ?? trajectory.revision, patch: value },
      draft?.onSaved,
    );
  return (
    <details className="border-t px-3 text-xs">
      <summary className="cursor-pointer py-2">Timeline settings</summary>
      {/* Keep the scrollport off the fieldset so Chromium does not reset its
          scroll position between the pointer release and the native click. */}
      <div className="max-h-[45dvh] overflow-y-auto">
        <fieldset disabled={mutation.isPending} className="space-y-3 pb-2">
          <form
            className="flex items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              patch({
                duration_seconds: Number(
                  new FormData(event.currentTarget).get("duration"),
                ),
              });
            }}
          >
            <label>
              Duration (s)
              <Input
                name="duration"
                key={duration}
                type="number"
                step="any"
                min="0.000001"
                defaultValue={duration}
                required
                className="w-28"
              />
            </label>
            <Button size="sm" type="submit">
              Save duration
            </Button>
          </form>
          <CameraProgressEditor
            revision={trajectory.revision}
            track={
              authored?.camera_progress === null
                ? null
                : (authored?.camera_progress ?? "legacy")
            }
            duration={duration}
            onSeek={onSeek}
            onChange={(camera_progress, draft) =>
              patch({ camera_progress }, draft)
            }
          />
          <SecondsOrientationEditor
            revision={trajectory.revision}
            track={authored?.orientation ?? "legacy"}
            duration={duration}
            onSeek={onSeek}
            onChange={(orientation, draft) => patch({ orientation }, draft)}
          />
          <SecondsFocusEditor
            revision={trajectory.revision}
            track={authored?.depth_of_field ?? "legacy"}
            duration={duration}
            onSeek={onSeek}
            onChange={(depth_of_field, draft) =>
              patch({ depth_of_field }, draft)
            }
          />
        </fieldset>
      </div>
      {mutation.error && (
        <p role="alert" className="pb-2 text-destructive">
          {mutation.error.message}
        </p>
      )}
    </details>
  );
}
