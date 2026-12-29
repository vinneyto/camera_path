"use client";

import { usePatchProjectTimeline } from "@camera-path/actions/mutations/projects/use-patch-project-timeline";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCompiledTrajectoryQuery } from "@camera-path/api/project";
import { useSceneModels } from "@camera-path/api/resources";
import { useProjectId, useSceneReviewActive } from "@camera-path/store";
import { getProjectClock } from "@camera-path/trajectory-math";
import type { DropInTrack, FadeInTrack } from "@camera-path/types/api";
import { Button } from "@camera-path/ui-kit";
import { useState } from "react";

type EffectKind = "fade_in" | "drop_in";
type EffectTrack = FadeInTrack | DropInTrack;
const axes = ["X", "Y", "Z"] as const;

export function ObjectEffectEditor() {
  const { canEdit } = useAuth();
  const projectId = useProjectId();
  const review = useSceneReviewActive();
  const { data: trajectory } = useCompiledTrajectoryQuery(projectId);
  const { data: scene } = useSceneModels();
  const save = usePatchProjectTimeline();
  const [kind, setKind] = useState<EffectKind>("fade_in");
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
  const stale =
    kind === "fade_in"
      ? timeline?.stale_fade_in_tracks
      : timeline?.stale_drop_in_tracks;
  const active =
    kind === "fade_in" ? timeline?.fade_in_tracks : timeline?.drop_in_tracks;
  const tracks = [...(active ?? []), ...(stale ?? [])];
  const staleIds = new Set(stale?.map(({ target }) => target.id));
  const targets = scene.data.filter(
    (object) =>
      !object.light &&
      !object.skybox &&
      (kind === "drop_in" ||
        object.group ||
        object.primitive ||
        object.format === "glb") &&
      !staleIds.has(object.id),
  );
  if (
    !scene.data.some((object) => !object.light && !object.skybox) &&
    !timeline?.stale_fade_in_tracks?.length &&
    !timeline?.stale_drop_in_tracks?.length
  )
    return null;
  const object = targets.find(({ id }) => id === targetId);
  const track = tracks.find(({ target }) => target.id === targetId);
  const duration = getProjectClock(trajectory).duration;
  const drop = track?.kind === "drop_in" ? track : undefined;
  const saveTracks = (next: EffectTrack[]) =>
    save.mutate({
      revision: trajectory.revision,
      patch:
        kind === "fade_in"
          ? { fade_in_tracks: next.filter((item) => item.kind === "fade_in") }
          : { drop_in_tracks: next.filter((item) => item.kind === "drop_in") },
    });

  return (
    <details className="pointer-events-auto w-fit max-w-full rounded-md border bg-card px-2 py-1 text-xs shadow-sm">
      <summary className="cursor-pointer px-1 py-1">Object animation</summary>
      <form
        key={`${trajectory.revision}:${kind}:${targetId}`}
        className="flex flex-wrap items-end gap-2 p-1"
        onSubmit={(event) => {
          event.preventDefault();
          if (!object || save.isPending) return;
          const values = new FormData(event.currentTarget);
          const common = {
            target: {
              kind: object.group ? ("group" as const) : ("placement" as const),
              id: object.id,
            },
            start_seconds: Number(values.get("start")),
            duration_seconds: Number(values.get("duration")),
            enabled: values.has("enabled"),
          };
          saveTracks([
            ...tracks.filter(({ target }) => target.id !== targetId),
            kind === "fade_in"
              ? { ...common, kind }
              : {
                  ...common,
                  kind,
                  distance_metres: Number(values.get("distance")),
                  direction: [
                    Number(values.get("X")),
                    Number(values.get("Y")),
                    Number(values.get("Z")),
                  ],
                },
          ]);
        }}
      >
        <label className="grid gap-1">
          Effect
          <select
            className="rounded border bg-background p-1"
            value={kind}
            disabled={save.isPending}
            onChange={(event) => {
              setKind(event.target.value === "drop_in" ? "drop_in" : "fade_in");
              setTargetId("");
            }}
          >
            <option value="fade_in">Fade-in</option>
            <option value="drop_in">Drop-in</option>
          </select>
        </label>
        <label className="grid gap-1">
          Target
          <select
            className="max-w-60 rounded border bg-background p-1"
            value={targetId}
            disabled={save.isPending}
            onChange={(event) => setTargetId(event.target.value)}
          >
            <option value="">
              {kind === "fade_in"
                ? "Select a mesh or group"
                : "Select an object or group"}
            </option>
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
            {kind === "drop_in" && (
              <>
                <label className="grid gap-1">
                  Distance (m)
                  <input
                    className="w-20 rounded border bg-background p-1"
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
