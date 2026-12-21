import type {
  CommentSceneCommit,
  LibraryAsset,
  SceneObject,
} from "@camera-path/types/api";
import { getLibraryAsset } from "../client/generated/client";
import { ApiError } from "../client/orval-fetch";

export async function loadCommentSceneAssets(
  canonical: SceneObject[],
  newer: CommentSceneCommit[],
  signal: AbortSignal,
) {
  const ids = new Set<string>();
  const touched = new Set<string>();
  for (const entry of newer) {
    for (const command of entry.inverse) {
      touched.add(command.object_id);
      const asset =
        command.op === "create"
          ? command.data.asset
          : command.op === "update"
            ? command.changes.asset
            : null;
      if (asset) ids.add(asset.asset_id);
    }
  }
  for (const object of canonical) {
    if (touched.has(object.id) && object.library_asset_id)
      ids.add(object.library_asset_id);
  }
  const assets: LibraryAsset[] = [];
  for (const id of ids) {
    signal.throwIfAborted();
    try {
      const asset = await getLibraryAsset(id, { signal });
      if (asset.status === 200) assets.push(asset.data);
    } catch (error) {
      // The reducer reports the exact missing file at the relevant operation.
      if (!(error instanceof ApiError && error.status === 404)) throw error;
    }
  }
  return assets;
}
