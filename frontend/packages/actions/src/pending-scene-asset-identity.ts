import type { PendingCommentSceneDiffs } from "@camera-path/types/api";
import type { ScenePreviewAsset } from "./scene-preview-types";

export function pendingSceneAssetIdentity(
  discovery: PendingCommentSceneDiffs,
  assets: ReadonlyMap<string, ScenePreviewAsset>,
) {
  return JSON.stringify(
    discovery.proposals.flatMap(({ operations }) =>
      operations.map((op) => {
        const ref =
          op.op === "create_model"
            ? op.data.asset
            : op.op === "update_model"
              ? op.changes.asset
              : op.op === "set_skybox"
                ? op.asset
                : null;
        if (!ref) return null;
        const asset = assets.get(ref.asset_id);
        const file = asset?.files.find(({ id }) => id === ref.file_id);
        // The URL is transport, not a byte identity. Only the exact file and
        // metadata that decide whether the operation can use it matter here.
        return [
          asset?.id,
          asset?.status,
          file?.id,
          file?.format,
          !!file?.download_url,
          op.op === "set_skybox" && [asset?.primary_file_id, file?.size_bytes],
        ];
      }),
    ),
  );
}
