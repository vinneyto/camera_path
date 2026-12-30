import type { ScenePresentation } from "@camera-path/store/editor-store";
import type { SceneObject } from "@camera-path/types/api";

export type ScenePanorama = {
  object: SceneObject;
  owner: string;
  isPreview: boolean;
};

export function readScenePanorama(
  objects: readonly SceneObject[] | undefined,
  presentation?: ScenePresentation,
  base?: readonly SceneObject[],
  timelineSkyboxId?: string,
  effectiveVisibility?: ReadonlyMap<string, boolean>,
): ScenePanorama | undefined {
  const object = objects?.find(
    ({ skybox, visible, id }) =>
      skybox &&
      (effectiveVisibility?.get(id) ?? (visible || id === timelineSkyboxId)),
  );
  if (!object) return;
  const fileIdentity = (skybox: SceneObject) => [
    skybox.project_id,
    skybox.id,
    skybox.library_asset_id,
    skybox.library_asset_file_id,
    skybox.format,
  ];
  const file = fileIdentity(object);
  const saved = base?.find(({ skybox }) => skybox);
  const incarnation = presentation?.draftPlacements?.get(object.id);
  const isPreview = Boolean(
    presentation &&
    (incarnation !== undefined ||
      presentation.recreatedIds?.has(object.id) ||
      !saved ||
      fileIdentity(saved).some((value, index) => value !== file[index])),
  );
  // A proposal-owned texture isn't evidence that its saved counterpart loaded.
  // Within an owner, a signed URL is only transport; never include it here.
  return {
    object,
    owner: JSON.stringify([
      ...file,
      isPreview ? (incarnation ?? "preview") : null,
    ]),
    isPreview,
  };
}
