import type { PendingCommentSceneDiffs } from "@camera-path/types/api";
import type { ScenePreviewAsset } from "./scene-preview-types";
import { sceneProposalAssetReferences } from "./scene-proposal-asset-references";

export function pendingSceneAssetIdentity(
  discovery: PendingCommentSceneDiffs,
  assets: ReadonlyMap<string, ScenePreviewAsset>,
) {
  return JSON.stringify(
    discovery.proposals.flatMap((proposal) =>
      sceneProposalAssetReferences(proposal).map((ref) => {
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
          ref.panorama && [asset?.primary_file_id, file?.size_bytes],
        ];
      }),
    ),
  );
}
