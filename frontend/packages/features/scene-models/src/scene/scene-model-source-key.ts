import type { SceneObject } from "@camera-path/types/api";

export function sceneModelSourceKey(model: SceneObject) {
  return JSON.stringify([
    model.library_asset_id,
    model.library_asset_file_id,
    model.format,
    model.primitive ?? null,
  ]);
}
