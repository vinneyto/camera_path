"use client";

import { usePatchProjectTimeline } from "@camera-path/actions/mutations/projects/use-patch-project-timeline";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCompiledTrajectoryQuery } from "@camera-path/api/project";
import { useSceneModels } from "@camera-path/api/resources";
import { useProjectId, useSceneReviewActive } from "@camera-path/store";
import { getProjectClock } from "@camera-path/trajectory-math";
import type { FadeInTrack } from "@camera-path/types/api";
import { Button } from "@camera-path/ui-kit";
import { useState } from "react";

export function ObjectEffectEditor() {
  const { canEdit } = useAuth();
  const projectId = useProjectId();
  const review = useSceneReviewActive();
  const { data: trajectory } = useCompiledTrajectoryQuery(projectId);
  const { data: scene } = useSceneModels();
  const save = usePatchProjectTimeline();
  const [targetId, setTargetId] = useState("");
  if (
    !canEdit ||
    review ||
    !trajectory ||
    !scene ||
    scene.headers.get("etag") !== `"${trajectory.revision}"`
  )
    return null;

  const timeline = trajectory.timeline;
  const tracks = [
    ...(timeline?.fade_in_tracks ?? []),
    ...(timeline?.stale_fade_in_tracks ?? []),
  ];
  const staleIds = new Set(
    timeline?.stale_fade_in_tracks?.map(({ target }) => target.id),
  );
  const targets = scene.data.filter(
    (object) =>
      !object.light &&
      !object.skybox &&
      (object.group || object.primitive || object.format === "glb") &&
      !staleIds.has(object.id),
  );
  if (!targets.length && !staleIds.size) return null;
  const object = targets.find(({ id }) => id === targetId);
  const track = tracks.find(({ target }) => target.id === targetId);
  const duration = getProjectClock(trajectory).duration;
  const saveTracks = (next: FadeInTrack[]) =>
    save.mutate({
      revision: trajectory.revision,
      patch: { fade_in_tracks: next },
    });

  return (
    <details className="pointer-events-auto w-fit max-w-full rounded-md border bg-card px-2 py-1 text-xs shadow-sm">
      <summary className="cursor-pointer px-1 py-1">Fade-in tracks</summary>
      <form
        key={`${trajectory.revision}:${targetId}`}
        className="flex flex-wrap items-end gap-2 p-1"
        onSubmit={(event) => {
          event.preventDefault();
          if (!object || save.isPending) return;
          const values = new FormData(event.currentTarget);
          const next: FadeInTrack = {
            kind: "fade_in",
            target: {
              kind: object.group ? "group" : "placement",
              id: object.id,
            },
            start_seconds: Number(values.get("start")),
            duration_seconds: Number(values.get("duration")),
            enabled: values.has("enabled"),
          };
          saveTracks([
            ...tracks.filter(({ target }) => target.id !== targetId),
            next,
          ]);
        }}
      >
        <label className="grid gap-1">
          Target
          <select
            className="max-w-60 rounded border bg-background p-1"
            value={targetId}
            disabled={save.isPending}
            onChange={(event) => setTargetId(event.target.value)}
          >
            <option value="">Select a mesh or group</option>
            {targets.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
                {tracks.some(({ target }) => target.id === id)
                  ? " (track)"
                  : ""}
              </option>
            ))}
            {[...staleIds].map((id) => (
              <option key={id} value={id}>
                Unavailable target · {id}
              </option>
            ))}
          </select>
        </label>
        {object && (
          <>
            <label className="grid gap-1">
              Start (s)
              <input
                className="w-20 rounded border bg-background p-1"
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
                className="w-20 rounded border bg-background p-1"
                name="duration"
                type="number"
                step="any"
                min={0}
                max={duration}
                required
                defaultValue={track?.duration_seconds ?? Math.min(1, duration)}
              />
            </label>
            <label className="flex items-center gap-1 pb-1">
              <input
                name="enabled"
                type="checkbox"
                defaultChecked={track?.enabled !== false}
              />
              Enabled
            </label>
            <Button type="submit" size="sm" disabled={save.isPending}>
              Save track
            </Button>
          </>
        )}
        {track && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={save.isPending}
            onClick={() =>
              saveTracks(tracks.filter(({ target }) => target.id !== targetId))
            }
          >
            Remove track
          </Button>
        )}
      </form>
      {save.error && (
        <p className="p-1 text-destructive" role="alert">
          {save.error.message}
        </p>
      )}
    </details>
  );
}
