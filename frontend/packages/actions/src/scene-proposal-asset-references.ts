import type { CommentSceneDiff } from "@camera-path/types/api";

type Reference = {
  asset_id: string;
  file_id: string;
  panorama: boolean;
};

export function sceneProposalAssetReferences({
  operations,
  projection,
}: CommentSceneDiff): Reference[] {
  if (projection !== undefined)
    return (projection?.required_files ?? []).map((ref) => ({
      ...ref,
      panorama: ref.format === "png",
    }));
  return operations.flatMap((op) => {
    const ref =
      op.op === "create_model"
        ? op.data.asset
        : op.op === "update_model"
          ? op.changes.asset
          : op.op === "set_skybox"
            ? op.asset
            : null;
    return ref ? [{ ...ref, panorama: op.op === "set_skybox" }] : [];
  });
}
