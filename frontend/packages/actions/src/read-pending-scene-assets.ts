import { getLibraryAsset } from "@camera-path/api/client/generated/client";
import { ApiError } from "@camera-path/api/client/orval-fetch";
import { assertReviewPanorama } from "@camera-path/api/resources/assert-review-panorama";
import type {
  LibraryAsset,
  PendingCommentSceneDiffs,
  PublicPendingScenePreviews,
} from "@camera-path/types/api";
import type { ScenePreviewAsset } from "./scene-preview-types";

export async function readPendingSceneAssets(
  discovery: PendingCommentSceneDiffs | PublicPendingScenePreviews,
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
  const resolved = new Map<string, ScenePreviewAsset>();
  if ("preview_assets" in discovery) {
    for (const {
      asset_id,
      file_id,
      format,
      size_bytes,
      download_url,
    } of discovery.preview_assets) {
      const asset: ScenePreviewAsset = resolved.get(asset_id) ?? {
        id: asset_id,
        status: "ready",
        primary_file_id: null,
        files: [],
      };
      // The public resolver only exposes PNG dependencies when they are the primary panorama.
      if (format === "png") asset.primary_file_id = file_id;
      asset.files.push({ id: file_id, format, size_bytes, download_url });
      resolved.set(asset_id, asset);
    }
    signal.throwIfAborted();
    // Public PNGs are checked by the scoped acquisition owner after confirmation.
    return resolved;
  }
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
      resolved.set(id, asset);
    }),
  );
  await Promise.all(
    [...panoramas].map(async ([id, files]) => {
      const asset = resolved.get(id);
      if (!asset || asset.status !== "ready") return;
      const invalid = new Set<string>();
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
      if (invalid.size)
        resolved.set(id, {
          ...asset,
          files: asset.files.filter(({ id }) => !invalid.has(id)),
        });
    }),
  );
  signal.throwIfAborted();
  return resolved;
}
