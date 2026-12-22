import { getLibraryAsset } from "@camera-path/api/client/generated/client";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { assertReviewPanorama } from "@camera-path/api/resources/assert-review-panorama";
import type {
  LibraryAsset,
  PendingCommentSceneDiffs,
} from "@camera-path/types/api";

export async function readPendingSceneAssets(
  discovery: PendingCommentSceneDiffs,
  signal: AbortSignal,
) {
  const ids = new Set<string>();
  const panoramas = new Map<string, Set<string>>();
  for (const { operations } of discovery.proposals) {
    for (const op of operations) {
      const ref =
        op.op === "create_model"
          ? op.data.asset
          : op.op === "update_model"
            ? op.changes.asset
            : op.op === "set_skybox"
              ? op.asset
              : null;
      if (!ref) continue;
      ids.add(ref.asset_id);
      if (op.op === "set_skybox") {
        const files = panoramas.get(ref.asset_id) ?? new Set<string>();
        files.add(ref.file_id);
        panoramas.set(ref.asset_id, files);
      }
    }
  }
  const resolved = new Map<string, LibraryAsset>();
  await Promise.all(
    [...ids].map(async (id) => {
      let asset: LibraryAsset;
      try {
        const response = await getLibraryAsset(id, { signal });
        if (response.status !== 200 || response.data.id !== id) return;
        asset = response.data;
      } catch (error) {
        if (error instanceof ApiError && [403, 404].includes(error.status))
          return;
        throw error;
      }
      const invalid = new Set<string>();
      const files = panoramas.get(id);
      if (files && asset.status === "ready") {
        await Promise.all(
          asset.files.map(async (file) => {
            if (
              !files.has(file.id) ||
              file.id !== asset.primary_file_id ||
              file.format !== "png" ||
              !file.download_url ||
              file.size_bytes > 20 * 1024 * 1024
            )
              return;
            try {
              await assertReviewPanorama(file.download_url, signal);
            } catch {
              signal.throwIfAborted();
              invalid.add(file.id);
            }
          }),
        );
      }
      resolved.set(
        id,
        invalid.size
          ? {
              ...asset,
              files: asset.files.filter(({ id }) => !invalid.has(id)),
            }
          : asset,
      );
    }),
  );
  signal.throwIfAborted();
  return resolved;
}
