import type {
  CommentSceneDiff,
  SceneDiffAsset,
  SceneObject,
} from "@camera-path/types/api";
import { foldProjectedSceneDiff } from "./fold-projected-scene-diff";
import { isTimelineProposalOperation } from "./is-timeline-proposal-operation";
import type { ScenePreviewAsset } from "./scene-preview-types";

const NEW_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function foldCommentSceneDiff(
  projectId: string,
  before: readonly SceneObject[],
  operations: readonly CommentSceneDiff["operations"][number][],
  assets: ReadonlyMap<string, ScenePreviewAsset>,
  pinLinks: ReadonlySet<string> = new Set(),
  visit?: (
    operation: CommentSceneDiff["operations"][number],
    index: number,
    target: SceneObject | undefined,
  ) => void,
  projected?: {
    projection: CommentSceneDiff["projection"];
    sceneEtag?: string;
    recreatedIds?: ReadonlySet<string>;
  },
): SceneObject[] {
  if (projected?.projection !== undefined)
    return foldProjectedSceneDiff(
      projectId,
      before,
      operations,
      assets,
      pinLinks,
      {
        ...projected,
        projection: projected.projection,
      },
    );
  if (
    operations.some(
      ({ op }) =>
        op === "group_objects" ||
        op === "ungroup_objects" ||
        op === "decompose_glb",
    )
  )
    throw new Error(
      "The server projection for this structural proposal is missing.",
    );
  const objects = new Map(before.map((object) => [object.id, object]));
  const canonical = new Map(objects);
  let skyboxSet = false;

  function resolveFile(ref: SceneDiffAsset, panorama = false) {
    const asset = assets.get(ref.asset_id);
    const file = asset?.files.find(({ id }) => id === ref.file_id);
    if (
      asset?.id !== ref.asset_id ||
      asset.status !== "ready" ||
      !file?.download_url
    )
      throw new Error("The exact Library file is missing or not ready.");
    const { format } = file;
    if (
      panorama
        ? format !== "png" ||
          asset.primary_file_id !== file.id ||
          file.size_bytes > 20 * 1024 * 1024
        : format !== "glb" && format !== "ply" && format !== "sog"
    )
      throw new Error(
        "The exact Library file does not support this placement.",
      );
    return {
      library_asset_id: asset.id,
      library_asset_file_id: file.id,
      download_url: file.download_url,
      format: format as SceneObject["format"],
    };
  }

  function newObject(id: string, name: string): SceneObject {
    if (objects.has(id) || !NEW_ID.test(id))
      throw new Error("The new scene object ID is invalid or already used.");
    return {
      id,
      project_id: projectId,
      name,
      sort_order: objects.size,
      visible: true,
      library_asset_id: null,
      library_asset_file_id: null,
      download_url: null,
      format: null,
      primitive: null,
      light: null,
      skybox: false,
      parent_id: null,
      position: [0, 0, 0],
      quaternion: [0, 0, 0, 1],
      scale: [1, 1, 1],
    };
  }

  function setModel(object: SceneObject) {
    const seen = new Set([object.id]);
    for (let id = object.parent_id; id !== null;) {
      if (seen.has(id)) throw new Error("The parent would create a cycle.");
      const target = objects.get(id);
      if (!target || target.light || target.skybox)
        throw new Error("The parent model does not exist.");
      seen.add(id);
      id = target.parent_id;
    }
    objects.set(object.id, object);
  }

  function normalize(q: SceneObject["quaternion"]): SceneObject["quaternion"] {
    const largest = Math.max(...q.map(Math.abs));
    if (!(largest > 0) || !Number.isFinite(largest))
      throw new Error("Quaternion must be finite and nonzero.");
    const scaled = q.map((value) => value / largest);
    const length = Math.hypot(...scaled);
    return scaled.map((value) => value / length) as SceneObject["quaternion"];
  }

  function remove(object: SceneObject) {
    if ([...objects.values()].some(({ parent_id }) => parent_id === object.id))
      throw new Error("Move or remove child models first.");
    if (pinLinks.has(object.id))
      throw new Error("The scene object is linked to a comment.");
    objects.delete(object.id);
  }

  for (const [index, op] of operations.entries()) {
    if (
      op.op === "set_trajectory" ||
      op.op === "set_pipeline_draft" ||
      op.op === "set_viewport_background" ||
      op.op === "set_viewport_vignette" ||
      isTimelineProposalOperation(op)
    )
      continue;
    if (op.op === "create_anchor") {
      // This operation has no placement identity and cannot change the graph.
      visit?.(op, index, undefined);
      continue;
    }
    const id = op.object_id;
    const target = objects.get(id);
    try {
      visit?.(op, index, target);
      switch (op.op) {
        case "create_model": {
          const { asset, primitive, name, quaternion, ...fields } = op.data;
          if (!!asset === !!primitive)
            throw new Error("A model requires exactly one source.");
          setModel({
            ...newObject(id, name),
            ...fields,
            ...(asset
              ? resolveFile(asset)
              : {
                  primitive: JSON.stringify({
                    type: primitive!.type,
                    color: primitive!.color ?? "#60a5fa",
                  }),
                }),
            ...(quaternion ? { quaternion: normalize(quaternion) } : {}),
          });
          break;
        }
        case "update_model":
        case "delete_model": {
          if (!target || target.skybox || target.light)
            throw new Error("The target model does not exist.");
          if (target.group)
            throw new Error("A model operation cannot target a scene group.");
          if (op.op === "delete_model") {
            remove(target);
            break;
          }
          // The server rejects authored TRS fields, even if their values are unchanged.
          if (
            target.local_matrix != null &&
            ("position" in op.changes ||
              "quaternion" in op.changes ||
              "scale" in op.changes)
          )
            throw new Error(
              "Legacy transforms cannot update a matrix-backed placement.",
            );
          const { asset, quaternion, ...fields } = op.changes;
          if (asset && !target.library_asset_id)
            throw new Error("Only a Library model can replace its file.");
          setModel({
            ...target,
            ...fields,
            ...(asset ? resolveFile(asset) : {}),
            ...(quaternion ? { quaternion: normalize(quaternion) } : {}),
          });
          break;
        }
        case "create_light": {
          const { name, light, visible = true, position } = op.data;
          if (position && light.type !== "point")
            throw new Error("Only point lights have a position.");
          const object = newObject(id, name);
          objects.set(id, {
            ...object,
            light,
            visible,
            position:
              position ??
              (light.type === "point" ? [2, 3, 2] : object.position),
          });
          break;
        }
        case "update_light":
          if (!target?.light)
            throw new Error("The target light does not exist.");
          if (op.changes.light && op.changes.light.type !== target.light.type)
            throw new Error("The light type cannot change.");
          if (op.changes.position && target.light.type !== "point")
            throw new Error("Only point lights have a position.");
          if (target.local_matrix != null && "position" in op.changes)
            throw new Error(
              "Legacy transforms cannot update a matrix-backed placement.",
            );
          objects.set(id, { ...target, ...op.changes });
          break;
        case "delete_light":
          if (!target?.light)
            throw new Error("The target light does not exist.");
          remove(target);
          break;
        case "set_skybox": {
          const existing = [...objects.values()].find(
            (object) => object.skybox,
          );
          if (
            skyboxSet ||
            (existing && existing.id !== id) ||
            (target && !target.skybox)
          )
            throw new Error("The skybox must use the existing placement ID.");
          skyboxSet = true;
          if (!op.asset) {
            if (!existing) throw new Error("The target skybox does not exist.");
            remove(existing);
            break;
          }
          objects.set(id, {
            ...(existing ?? newObject(id, "Skybox")),
            ...resolveFile(op.asset, true),
            skybox: true,
            visible: op.visible ?? true,
          });
          break;
        }
        default:
          throw new Error("This scene operation is not supported.");
      }
    } catch (error) {
      throw new Error(
        `Operation ${index + 1}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (
    operations.length &&
    operations.every(
      ({ op }) =>
        op === "create_anchor" ||
        op === "set_viewport_background" ||
        op === "set_viewport_vignette",
    )
  )
    return before.slice();
  return [...objects.values()].map((object, sort_order) => {
    const previous = canonical.get(object.id);
    const download_url =
      previous?.download_url &&
      previous.library_asset_id === object.library_asset_id &&
      previous.library_asset_file_id === object.library_asset_file_id &&
      previous.format === object.format
        ? previous.download_url
        : object.download_url;
    return object.sort_order === sort_order &&
      object.download_url === download_url
      ? object
      : { ...object, sort_order, download_url };
  });
}
