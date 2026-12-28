import type { SceneObject } from "@camera-path/types/api";
import type { CommentPreviewSurface } from "@camera-path/types/editor-state";
import { sameSceneModelGeometry } from "@camera-path/types/same-scene-model-geometry";

type Graph = {
  objects: readonly SceneObject[];
  ids: ReadonlyMap<string, symbol>;
};

/** Attribute only exact standalone surfaces, never a geometry made from two proposals. */
export function updateCommentPreviewSurfaces(
  owners: Map<string, CommentPreviewSurface>,
  canonical: Graph,
  previous: Graph,
  next: Graph,
  standalone: Graph,
  surface?: CommentPreviewSurface,
) {
  if (previous.objects === next.objects) return;
  const byId = (graph: Graph) => new Map(graph.objects.map((o) => [o.id, o]));
  const base = byId(canonical);
  const prior = byId(previous);
  const presented = byId(next);
  const exact = byId(standalone);
  function matches(
    id: string,
    against: Graph,
    objects: ReturnType<typeof byId>,
  ) {
    return sameSceneModelGeometry(
      id,
      objects,
      presented,
      (ancestor) => next.ids.get(ancestor) === against.ids.get(ancestor),
    );
  }
  for (const id of owners.keys()) if (!presented.has(id)) owners.delete(id);
  for (const { id, group, skybox, light } of next.objects) {
    if (group || skybox || light || matches(id, canonical, base)) {
      owners.delete(id);
      continue;
    }
    if (matches(id, previous, prior)) continue;
    // Visibility inherited from a parent matters just as much as world pose.
    let visible = true;
    for (
      let item = presented.get(id);
      item;
      item = presented.get(item.parent_id ?? "")
    )
      if (!item.visible) {
        visible = false;
        break;
      }
    if (visible && surface && matches(id, standalone, exact))
      owners.set(id, surface);
    else owners.delete(id);
  }
}
