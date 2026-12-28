import type {
  SceneObject,
  VisibilityTarget,
  VisibilityTrack,
} from "@camera-path/types/api";

export type VisibilityTargetChoice = {
  target: VisibilityTarget;
  label: string;
  track?: VisibilityTrack;
  retired?: true;
};

export function listVisibilityTargetChoices(
  projectId: string,
  objects: readonly SceneObject[],
  active: readonly VisibilityTrack[],
  stale: readonly VisibilityTrack[],
) {
  const reserved = new Set(stale.map((track) => track.target.id));
  const byTarget = new Map(active.map((track) => [track.target.id, track]));
  const labels = new Map<string, number>();
  const choices: VisibilityTargetChoice[] = [];
  for (const object of objects) {
    if (
      object.project_id !== projectId ||
      object.light ||
      object.skybox ||
      reserved.has(object.id)
    )
      continue;
    const kind = object.group ? "group" : "placement";
    const label = `${object.name || object.id} (${kind})`;
    const track = byTarget.get(object.id);
    labels.set(label, (labels.get(label) ?? 0) + 1);
    choices.push({
      target: { kind, id: object.id },
      label,
      track: track?.target.kind === kind ? track : undefined,
    });
  }
  const repairChoices: VisibilityTargetChoice[] = stale.map((track) => ({
    target: track.target,
    label: `Retired ${track.target.kind}: ${track.target.id}`,
    track,
    retired: true,
  }));
  return {
    choices: choices.map((choice) =>
      (labels.get(choice.label) ?? 0) > 1
        ? { ...choice, label: `${choice.label} · ${choice.target.id}` }
        : choice,
    ),
    repairChoices,
  };
}
