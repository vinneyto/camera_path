import type { Object3D, Scene } from "three";
import type { ViewportOffsets } from "./resolve-viewport-offsets";
import { viewportTimelinePlacements } from "./viewport-timeline-placements";
import { viewportTimelineVisibilityDependents } from "./with-viewport-timeline-visibility-dependents";

/** Keep the accepted presentation on native objects for picking without changing their local matrices. */
export class ViewportObjectOffsets {
  private readonly managed = new Map<Object3D, boolean>();
  private offsets?: ViewportOffsets;

  constructor(private readonly scene: Scene) {}

  prepare(next?: ViewportOffsets) {
    const previous = this.offsets;
    const changed =
      (previous?.size ?? 0) !== (next?.size ?? 0) ||
      [...(next ?? [])].some(([id, value]) =>
        value.some(
          (coordinate, index) => coordinate !== previous?.get(id)?.[index],
        ),
      );
    if (next?.size || this.managed.size) this.apply(next);
    return {
      changed,
      rollback: () => {
        if (next?.size || this.managed.size || previous?.size)
          this.apply(previous);
      },
    };
  }

  reset() {
    if (this.managed.size) this.apply();
    this.offsets = undefined;
  }

  private apply(offsets?: ViewportOffsets) {
    for (const [node, autoUpdate] of this.managed) {
      node.matrixWorldAutoUpdate = autoUpdate;
      node.matrixWorldNeedsUpdate = true;
    }
    this.managed.clear();
    this.offsets = offsets;
    this.scene.updateMatrixWorld(true);
    if (!offsets?.size) return;
    // SceneClouds mounts a flat list of world-space roots. Snapshot all roots
    // before translating any, so a displacement is applied once per placement.
    this.scene.traverse((node) => {
      const id =
        viewportTimelinePlacements.get(node) ??
        viewportTimelineVisibilityDependents.get(node)?.id;
      const offset = id === undefined ? undefined : offsets.get(id);
      if (!offset) return;
      this.managed.set(node, node.matrixWorldAutoUpdate);
      node.matrixWorldAutoUpdate = false;
      const entries = node.matrixWorld.elements;
      entries[12] += offset[0];
      entries[13] += offset[1];
      entries[14] += offset[2];
    });
    this.scene.updateMatrixWorld(true);
  }
}
