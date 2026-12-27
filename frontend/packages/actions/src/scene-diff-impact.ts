import type { CommentSceneDiff, SceneObject } from "@camera-path/types/api";

export type SceneDiffImpact = {
  writes: ReadonlySet<string>;
  lineage: ReadonlySet<string>;
  sortSlots: ReadonlySet<number>;
};

/** Record dependencies without solving any transforms or reparenting. */
export function sceneDiffImpact(
  before: readonly SceneObject[],
  after: readonly SceneObject[],
  operations: CommentSceneDiff["operations"],
): SceneDiffImpact {
  const saved = new Map(before.map((object) => [object.id, object]));
  const displayed = new Map(after.map((object) => [object.id, object]));
  const roots = new Set<string>();
  const lineage = new Set<string>();
  const membership = new Set<string>();
  const sortSlots = new Set<number>();
  for (const op of operations) {
    if (op.op === "create_anchor") continue;
    roots.add(op.object_id);
    if (op.op === "group_objects") op.object_ids.forEach((id) => roots.add(id));
    const parent =
      op.op === "create_model"
        ? op.data.parent_id
        : op.op === "update_model"
          ? op.changes.parent_id
          : undefined;
    if (parent) lineage.add(parent);
  }
  for (const id of new Set([...saved.keys(), ...displayed.keys()])) {
    const old = saved.get(id);
    const next = displayed.get(id);
    if (old === next) continue;
    roots.add(id);
    if (old?.sort_order !== next?.sort_order) {
      if (old) sortSlots.add(old.sort_order);
      if (next) sortSlots.add(next.sort_order);
    }
    if (old?.parent_id !== next?.parent_id) {
      if (old?.parent_id) membership.add(old.parent_id);
      if (next?.parent_id) membership.add(next.parent_id);
    }
  }
  const writes = new Set([...roots, ...membership]);
  for (const graph of [saved, displayed]) {
    const children = new Map<string, string[]>();
    for (const object of graph.values()) {
      const { id, parent_id } = object;
      if (!parent_id) continue;
      const siblings = children.get(parent_id) ?? [];
      siblings.push(id);
      children.set(parent_id, siblings);
    }
    const descendants = new Set(roots);
    for (const id of descendants)
      for (const child of children.get(id) ?? []) descendants.add(child);
    descendants.forEach((id) => writes.add(id));
    const visited = new Set<string>();
    for (const id of [...writes, ...lineage]) {
      for (
        let parent = graph.get(id)?.parent_id;
        parent && !visited.has(parent);
      ) {
        visited.add(parent);
        lineage.add(parent);
        parent = graph.get(parent)?.parent_id;
      }
    }
  }
  return { writes, lineage, sortSlots };
}
