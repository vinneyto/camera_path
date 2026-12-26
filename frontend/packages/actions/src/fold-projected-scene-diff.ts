import type { CommentSceneDiff, SceneObject } from "@camera-path/types/api";
import type { ScenePreviewAsset } from "./scene-preview-types";

export function foldProjectedSceneDiff(
  projectId: string,
  canonical: readonly SceneObject[],
  operations: readonly CommentSceneDiff["operations"][number][],
  assets: ReadonlyMap<string, ScenePreviewAsset>,
  pinLinks: ReadonlySet<string>,
  {
    projection,
    sceneEtag,
    recreatedIds,
  }: {
    projection: Exclude<CommentSceneDiff["projection"], undefined>;
    sceneEtag?: string;
    recreatedIds?: ReadonlySet<string>;
  },
): SceneObject[] {
  if (projection === null)
    throw new Error(
      "This proposal no longer matches the saved scene or files.",
    );
  if (
    !Number.isSafeInteger(projection.scene_revision) ||
    projection.scene_revision < 0 ||
    sceneEtag !== `"${projection.scene_revision}"`
  )
    throw new Error("This proposal needs its exact saved scene revision.");

  // The final delta can hide a removal when a later operation reuses its ID.
  // Check authored removals against the current protected links as well.
  for (const op of operations) {
    if (
      pinLinks.has(op.object_id) &&
      (op.op === "delete_model" ||
        op.op === "delete_light" ||
        op.op === "ungroup_objects" ||
        (op.op === "set_skybox" && op.asset === null))
    )
      throw new Error("The scene object is linked to a comment.");
  }

  const fileKey = (asset: string, file: string, format: string) =>
    JSON.stringify([asset, file, format]);
  const urls = new Map<string, string>();
  for (const { asset_id, file_id, format } of projection.required_files) {
    const asset = assets.get(asset_id);
    const file = asset?.files.find((file) => file.id === file_id);
    if (
      asset?.id !== asset_id ||
      asset.status !== "ready" ||
      file?.format !== format ||
      !file.download_url ||
      (format === "png" &&
        (asset.primary_file_id !== file_id ||
          file.size_bytes > 20 * 1024 * 1024))
    )
      throw new Error(
        "An exact projected Library file is missing or not ready.",
      );
    urls.set(fileKey(asset_id, file_id, format), file.download_url);
  }

  const saved = new Map(canonical.map((object) => [object.id, object]));
  const objects = new Map(saved);
  for (const id of projection.removed_object_ids) {
    if (pinLinks.has(id))
      throw new Error("The scene object is linked to a comment.");
    if (!objects.delete(id))
      throw new Error("A projected removal is not in the saved scene.");
  }
  const upserts = new Map<string, Omit<SceneObject, "download_url">>();
  for (const object of projection.upserts) {
    if (object.project_id !== projectId || upserts.has(object.id))
      throw new Error("Invalid projected scene object.");
    upserts.set(object.id, object);
  }
  // An ordered delete/create can reproduce the exact same DTO and therefore
  // have no upsert, but must still use the draft owner and not the saved one.
  for (const id of recreatedIds ?? []) {
    const object = objects.get(id);
    if (object && !upserts.has(id)) upserts.set(id, object);
  }
  for (const [id, object] of upserts) {
    const original = saved.get(id);
    const {
      library_asset_id: asset,
      library_asset_file_id: file,
      format,
    } = object;
    let download_url: string | null = null;
    if (asset && file && format) {
      download_url =
        (!recreatedIds?.has(id) &&
        original?.library_asset_id === asset &&
        original.library_asset_file_id === file &&
        original.format === format
          ? original.download_url
          : null) ||
        urls.get(fileKey(asset, file, format)) ||
        null;
      if (!download_url)
        throw new Error("A projected placement's exact file is unavailable.");
    } else if (asset != null || file != null || format != null) {
      throw new Error(
        "A projected placement has an incomplete file reference.",
      );
    }
    objects.set(id, { ...object, download_url });
  }
  return [...objects.values()].sort((a, b) => a.sort_order - b.sort_order);
}
