"use client";

import { usePatchProjectTimeline } from "@camera-path/actions/mutations/projects/use-patch-project-timeline";
import { useAuth } from "@camera-path/api/identity/auth-provider";
import { useCompiledTrajectoryQuery } from "@camera-path/api/project";
import { useSceneModels } from "@camera-path/api/resources";
import { useProjectId, useSceneReviewActive } from "@camera-path/store";
import { getProjectClock } from "@camera-path/trajectory-math";
import type {
  DropInTrack,
  ExplodeKeyframe,
  ExplodeTrack,
  FadeInTrack,
  ProjectTimelinePatch,
} from "@camera-path/types/api";
import { Button } from "@camera-path/ui-kit";
import { useState } from "react";
import { ObjectExplodeKeys } from "./object-explode-keys";
import { ObjectIntervalFields } from "./object-interval-fields";

type EffectTrack = FadeInTrack | DropInTrack | ExplodeTrack;
type EffectKind = EffectTrack["kind"];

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
  const active = {
    fade_in: timeline?.fade_in_tracks,
    drop_in: timeline?.drop_in_tracks,
    explode: timeline?.explode_tracks,
  }[kind];
  const retired = {
    fade_in: timeline?.stale_fade_in_tracks,
    drop_in: timeline?.stale_drop_in_tracks,
    explode: timeline?.stale_explode_tracks,
  };
  const stale = retired[kind] ?? [];
  const tracks = [...(active ?? []), ...stale];
  const staleIds = new Set(stale.map(({ target }) => target.id));
  const placements = scene.data.filter(
    (object) => !object.light && !object.skybox,
  );
  if (
    !placements.length &&
    !Object.values(retired).some((list) => list?.length)
  )
    return null;
  const targets = placements.filter(
    (object) =>
      !staleIds.has(object.id) &&
      (kind === "drop_in" ||
        object.group ||
        (kind === "fade_in" && (object.primitive || object.format === "glb"))),
  );
  const object = targets.find(({ id }) => id === targetId);
  const track = tracks.find(({ target }) => target.id === targetId);
  const duration = getProjectClock(trajectory).duration;
  const otherTracks = tracks.filter(({ target }) => target.id !== targetId);
  const saveTracks = (next: EffectTrack[]) => {
    let patch: ProjectTimelinePatch;
    switch (kind) {
      case "fade_in":
        patch = {
          fade_in_tracks: next.filter((item) => item.kind === "fade_in"),
        };
        break;
      case "drop_in":
        patch = {
          drop_in_tracks: next.filter((item) => item.kind === "drop_in"),
        };
        break;
      case "explode":
        patch = {
          explode_tracks: next.filter((item) => item.kind === "explode"),
        };
        break;
    }
    save.mutate({ revision: trajectory.revision, patch });
  };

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
          const enabled = values.has("enabled");
          if (kind === "explode") {
            const keys: ExplodeKeyframe[] = values
              .getAll("key-id")
              .map((id) => {
                const interpolation = values.get(`interpolation-${id}`);
                return {
                  id: String(id),
                  time_seconds: Number(values.get(`time-${id}`)),
                  spread_metres: Number(values.get(`spread-${id}`)),
                  interpolation_to_next:
                    interpolation === "hold" || interpolation === "smoothstep"
                      ? interpolation
                      : "linear",
                };
              });
            keys.sort((left, right) => left.time_seconds - right.time_seconds);
            saveTracks([
              ...otherTracks,
              { kind, enabled, target: { kind: "group", id: object.id }, keys },
            ]);
            return;
          }
          const interval = {
            target: {
              kind: object.group ? ("group" as const) : ("placement" as const),
              id: object.id,
            },
            start_seconds: Number(values.get("start")),
            duration_seconds: Number(values.get("duration")),
            enabled,
          };
          saveTracks([
            ...otherTracks,
            kind === "fade_in"
              ? { ...interval, kind }
              : {
                  ...interval,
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
              setKind(event.target.value as EffectKind);
              setTargetId("");
            }}
          >
            <option value="fade_in">Fade-in</option>
            <option value="drop_in">Drop-in</option>
            <option value="explode">Explode</option>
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
            <option value="">Select a target</option>
            {targets.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
                {tracks.some(({ target }) => target.id === id)
                  ? " (track)"
                  : ""}
              </option>
            ))}
            {stale.map(({ target }) => (
              <option key={target.id} value={target.id}>
                Unavailable target · {target.id}
              </option>
            ))}
          </select>
        </label>
        {object && (
          <>
            {kind === "explode" ? (
              <ObjectExplodeKeys
                keys={track?.kind === "explode" ? track.keys : undefined}
                duration={duration}
                pending={save.isPending}
              />
            ) : (
              <ObjectIntervalFields
                kind={kind}
                track={track?.kind === "explode" ? undefined : track}
                duration={duration}
              />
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
            onClick={() => saveTracks(otherTracks)}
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
