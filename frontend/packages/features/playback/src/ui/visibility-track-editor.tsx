"use client";

import {
  useSaveVisibilityTracks,
  type VisibilityEditorAuthority,
} from "@camera-path/actions";
import {
  ApiError,
  getLatestObservedProjectRevision,
} from "@camera-path/api/client/orval-fetch";
import {
  useCompiledTrajectoryResource,
  useSceneModels,
} from "@camera-path/api/resources";
import { getProjectClock } from "@camera-path/trajectory-math";
import type { VisibilityTrack } from "@camera-path/types/api";
import { Button } from "@camera-path/ui-kit";
import { useState } from "react";
import {
  buildVisibilityTrackReplacement,
  type VisibilityTrackDraft,
} from "../model/build-visibility-track-replacement";
import {
  listVisibilityTargetChoices,
  type VisibilityTargetChoice,
} from "../model/list-visibility-target-choices";
import { VisibilityTrackKeyRow } from "./visibility-track-key-row";

type Review = VisibilityTrackDraft & {
  choice: VisibilityTargetChoice;
  baseline: VisibilityTrack[];
  revision: number;
  etag: string;
  duration: number;
  authority: VisibilityEditorAuthority;
};

export function VisibilityTrackEditor({
  projectId,
  authority,
  capability,
}: {
  projectId: string;
  authority: VisibilityEditorAuthority;
  capability: { supported: boolean; checking: boolean; check: () => void };
}) {
  const compiled = useCompiledTrajectoryResource(projectId);
  const scene = useSceneModels(projectId);
  const mutation = useSaveVisibilityTracks(projectId);
  const [draft, setDraft] = useState<Review | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const trajectory = compiled.data?.data;
  const etag = compiled.data?.headers.get("ETag");
  const revision = trajectory?.revision;
  const paired =
    !compiled.error &&
    !scene.error &&
    trajectory?.project_id === projectId &&
    Number.isSafeInteger(revision) &&
    getLatestObservedProjectRevision(projectId) <= trajectory.revision &&
    etag === `"${revision}"` &&
    etag === scene.data?.headers.get("ETag");
  const active = trajectory?.timeline?.visibility_tracks ?? [];
  const retired = trajectory?.timeline?.stale_visibility_tracks ?? [];
  const { choices, repairChoices } =
    !draft && paired && capability.supported
      ? listVisibilityTargetChoices(
          projectId,
          scene.data?.data ?? [],
          active,
          retired,
        )
      : { choices: [], repairChoices: [] };
  const changed =
    draft && (!paired || etag !== draft.etag || authority !== draft.authority);
  const replacement =
    draft &&
    buildVisibilityTrackReplacement(draft.baseline, draft, draft.duration);
  const canSave =
    capability.supported &&
    draft &&
    !changed &&
    !failure &&
    replacement &&
    "tracks" in replacement;

  if (!capability.supported && !draft) return null;

  return (
    <details className="border-t px-3 text-xs">
      <summary className="cursor-pointer py-2">Visibility tracks</summary>
      <div className="max-h-[45dvh] space-y-2 overflow-y-auto pb-2">
        {!paired && (
          <div className="space-y-1">
            <p role="status">
              Waiting for matching saved scene and timeline data.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={
                compiled.isFetching || scene.isFetching || mutation.isPending
              }
              onClick={() => {
                void compiled.refetch();
                void scene.refetch();
              }}
            >
              Refresh saved targets and timeline
            </Button>
          </div>
        )}
        {!draft && paired && (
          <label className="grid gap-1">
            Saved visibility target
            <select
              value=""
              className="min-w-0 rounded-md border bg-background p-1.5"
              disabled={!choices.length && !repairChoices.length}
              onChange={(event) => {
                const id = event.currentTarget.value;
                const choice = [...choices, ...repairChoices].find(
                  (item) => item.target.id === id,
                );
                if (!choice || revision === undefined || !etag || !trajectory)
                  return;
                setFailure(null);
                setDraft({
                  choice,
                  baseline: [...active, ...retired],
                  target: choice.target,
                  revision,
                  etag,
                  duration: getProjectClock(trajectory).duration,
                  authority,
                  enabled: choice.track?.enabled !== false,
                  keys: (choice.track?.keys ?? []).map((key) => ({
                    id: key.id,
                    seconds: String(key.time_seconds),
                    visible: key.value,
                  })),
                  remove: !!choice.retired,
                });
              }}
            >
              <option value="" disabled>
                {choices.length || repairChoices.length
                  ? "Choose a saved group or placement"
                  : "No saved targets or retired tracks"}
              </option>
              {choices.map(({ target, label, track }) => (
                <option key={target.id} value={target.id}>
                  {label}
                  {track ? " — has track" : ""}
                </option>
              ))}
              {repairChoices.length > 0 && (
                <optgroup label="Retired tracks · remove only">
                  {repairChoices.map(({ target, label }) => (
                    <option key={target.id} value={target.id}>
                      {label}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
        )}
        {draft && (
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              if (!canSave || !replacement || !("tracks" in replacement))
                return;
              try {
                if (
                  await mutation.save({
                    authority: draft.authority,
                    revision: draft.revision,
                    etag: draft.etag,
                    tracks: replacement.tracks,
                  })
                )
                  setDraft(null);
              } catch (error) {
                setFailure(
                  error instanceof ApiError &&
                    (error.status === 409 || error.status === 412)
                    ? "The timeline or editor session changed. No visibility changes were saved."
                    : error instanceof Error
                      ? error.message
                      : "Could not confirm the visibility save.",
                );
              }
            }}
          >
            <fieldset
              disabled={mutation.isPending || !capability.supported}
              className="space-y-2"
            >
              <legend className="font-medium">{draft.choice.label}</legend>
              {draft.choice.retired ? (
                <p>
                  This target is no longer eligible. Remove its retained track
                  before reauthoring.
                </p>
              ) : draft.remove ? (
                <p>Saving will remove this track and all its keys.</p>
              ) : (
                <>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          enabled: event.currentTarget.checked,
                        })
                      }
                    />
                    Enable visibility track
                  </label>
                  <ol className="space-y-2">
                    {draft.keys.map((key, index) => (
                      <VisibilityTrackKeyRow
                        key={key.id}
                        row={key}
                        index={index}
                        duration={draft.duration}
                        onChange={(row) =>
                          setDraft({
                            ...draft,
                            keys: draft.keys.map((item) =>
                              item.id === row.id ? row : item,
                            ),
                          })
                        }
                        onRemove={() =>
                          setDraft({
                            ...draft,
                            keys: draft.keys.filter(
                              (item) => item.id !== key.id,
                            ),
                          })
                        }
                      />
                    ))}
                  </ol>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={draft.keys.length >= 4096}
                      onClick={() =>
                        setDraft({
                          ...draft,
                          keys: [
                            ...draft.keys,
                            {
                              id: crypto.randomUUID(),
                              seconds: "",
                              visible: false,
                            },
                          ],
                        })
                      }
                    >
                      Add visibility key
                    </Button>
                    {draft.choice.track && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => setDraft({ ...draft, remove: true })}
                      >
                        Remove track…
                      </Button>
                    )}
                  </div>
                </>
              )}
              <div className="flex flex-wrap gap-2">
                <Button type="submit" size="sm" disabled={!canSave}>
                  {draft.remove
                    ? "Remove visibility track"
                    : "Save visibility track"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setDraft(null);
                    setFailure(null);
                  }}
                >
                  Discard visibility draft
                </Button>
              </div>
            </fieldset>
            {!capability.supported && (
              <div className="space-y-1">
                <p role={capability.checking ? "status" : "alert"}>
                  Visibility support is not confirmed. Your draft is kept.
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={capability.checking}
                  onClick={capability.check}
                >
                  Check visibility support
                </Button>
              </div>
            )}
            {changed && (
              <p role="status">
                The reviewed scene or timeline changed. Discard this draft and
                select the target again.
              </p>
            )}
            {failure && (
              <p role="alert" className="text-destructive">
                {failure} Discard this draft and review the saved track before
                trying again.
              </p>
            )}
            {!changed && !failure && replacement && "error" in replacement && (
              <p role="status">{replacement.error}</p>
            )}
          </form>
        )}
      </div>
    </details>
  );
}
