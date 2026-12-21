import type {
  CommentSceneCommit,
  LibraryAsset,
  LibraryAssetFile,
  SceneCommitAsset,
  SceneObject,
} from "@camera-path/types/api";

type PreviewAsset = Readonly<Pick<LibraryAsset, "id" | "status">> & {
  readonly files: readonly LibraryAssetFile[];
};

/** Execute only inverse commands, without reading or mutating any live state. */
export function previewCommentScene(
  projectId: string,
  canonical: SceneObject[],
  commits: CommentSceneCommit[],
  selectedId: string,
  assets: readonly PreviewAsset[],
  pinnedObjectIds: readonly string[],
): SceneObject[] {
  const index = commits.findIndex((commit) => commit.id === selectedId);
  if (index < 0) throw new Error("This scene commit no longer exists.");
  const objects = structuredClone(canonical).sort(
    (a, b) => a.sort_order - b.sort_order,
  );
  const byId = new Map(objects.map((object) => [object.id, object]));
  const byAsset = new Map(assets.map((asset) => [asset.id, asset]));
  const pinned = new Set(pinnedObjectIds);

  function model(reference: SceneCommitAsset) {
    const asset = byAsset.get(reference.asset_id);
    const file = asset?.files.find((item) => item.id === reference.file_id);
    if (
      asset?.status !== "ready" ||
      !file?.download_url ||
      (file.format !== "glb" && file.format !== "ply" && file.format !== "sog")
    ) {
      throw new Error(
        `Library file ${reference.file_id} in asset ${reference.asset_id} is unavailable or not a scene model.`,
      );
    }
    return {
      library_asset_id: asset.id,
      library_asset_file_id: file.id,
      download_url: file.download_url,
      format: file.format,
    };
  }

  function validateParent(id: string, parentId: string | null) {
    const seen = new Set([id]);
    while (parentId !== null) {
      if (seen.has(parentId))
        throw new Error("Scene hierarchy cannot contain a cycle.");
      const parent = byId.get(parentId);
      if (!parent || parent.light || parent.skybox)
        throw new Error(
          `Parent ${parentId} is missing or cannot have children.`,
        );
      seen.add(parentId);
      parentId = parent.parent_id;
    }
  }

  for (const commit of commits.slice(index + 1).reverse()) {
    for (const command of commit.inverse) {
      const id = command.object_id;
      const object = byId.get(id);
      try {
        if (command.op === "create") {
          if (object) throw new Error("Scene object ID is already in use.");
          const data = command.data;
          const parentId = data.parent_id ?? null;
          validateParent(id, parentId);
          const placement: SceneObject = {
            id,
            project_id: projectId,
            name: data.name,
            parent_id: parentId,
            visible: data.visible ?? true,
            position: [...(data.position ?? [0, 0, 0])],
            quaternion: [...(data.quaternion ?? [0, 0, 0, 1])],
            scale: [...(data.scale ?? [1, 1, 1])],
            primitive: data.primitive ? JSON.stringify(data.primitive) : null,
            light: data.light ? structuredClone(data.light) : null,
            sort_order: Math.min(
              data.sort_order ?? objects.length,
              objects.length,
            ),
            library_asset_id: null,
            library_asset_file_id: null,
            download_url: null,
            format: null,
            ...(data.asset && model(data.asset)),
          };
          objects.splice(placement.sort_order, 0, placement);
          byId.set(id, placement);
          continue;
        }
        if (!object || object.skybox)
          throw new Error("The target is missing or is a skybox.");
        if (object.library_asset_id && object.library_asset_file_id) {
          model({
            asset_id: object.library_asset_id,
            file_id: object.library_asset_file_id,
          });
        }
        if (command.op === "delete") {
          if (pinned.has(id))
            throw new Error("The target is referenced by a comment pin.");
          if (objects.some((child) => child.parent_id === id))
            throw new Error("Move or remove the target's children first.");
          objects.splice(objects.indexOf(object), 1);
          byId.delete(id);
          continue;
        }

        const {
          asset,
          light,
          parent_id,
          position,
          quaternion,
          scale,
          name,
          visible,
        } = command.changes;
        if (asset && !object.library_asset_id)
          throw new Error("Only placed models can replace their Library file.");
        if (light && object.light?.type !== light.type)
          throw new Error("Light settings must match the target light type.");
        if (
          object.light &&
          (parent_id != null ||
            quaternion ||
            scale ||
            (position && object.light.type !== "point"))
        ) {
          throw new Error(
            "Lights are root objects; only point lights have a position.",
          );
        }
        if (parent_id !== undefined) {
          validateParent(id, parent_id);
          object.parent_id = parent_id;
        }
        if (name != null) object.name = name;
        if (visible != null) object.visible = visible;
        if (position) object.position = [...position];
        if (quaternion) object.quaternion = [...quaternion];
        if (scale) object.scale = [...scale];
        if (light) object.light = structuredClone(light);
        if (asset) Object.assign(object, model(asset));
      } catch (error) {
        throw new Error(
          `Scene commit at revision ${commit.published_revision}, object ${id}: ${error instanceof Error ? error.message : "Invalid operation."}`,
        );
      }
    }
  }
  objects.forEach((object, order) => {
    object.sort_order = order;
  });
  return objects;
}
