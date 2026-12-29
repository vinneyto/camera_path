import { Mesh, type Material, type Scene } from "three";
import { viewportTimelinePlacements } from "./viewport-timeline-placements";

/** Drawing borrows independent materials. The live graph and pick bindings keep their originals. */
export class ViewportMeshFade {
  private copies = new Map<
    Mesh,
    { originals: Material[]; materials: Material[] }
  >();

  draw(
    scene: Scene,
    factors: ReadonlyMap<string, number> | undefined,
    draw: () => void,
  ) {
    const restore: Array<() => void> = [];
    const used = new Set<Mesh>();
    try {
      if (factors?.size) {
        scene.traverse((root) => {
          const id = viewportTimelinePlacements.get(root);
          const factor = id === undefined ? undefined : factors.get(id);
          if (factor === undefined || factor === 0 || !root.visible) return;
          root.traverse((mesh) => {
            if (!(mesh instanceof Mesh)) return;
            const original = mesh.material;
            const castShadow = mesh.castShadow;
            const originals: Material[] = Array.isArray(original)
              ? original
              : [original];
            let copy = this.copies.get(mesh);
            if (
              !copy ||
              copy.originals.length !== originals.length ||
              copy.originals.some(
                (material, index) => material !== originals[index],
              )
            ) {
              copy?.materials.forEach((material) => material.dispose());
              copy = {
                originals: [...originals],
                materials: originals.map((material) => material.clone()),
              };
              this.copies.set(mesh, copy);
            }
            used.add(mesh);
            copy.materials.forEach((material, index) => {
              const authored = originals[index];
              material.copy(authored);
              material.transparent = true;
              material.depthWrite = false;
              material.opacity = authored.opacity * factor;
              material.alphaTest = authored.alphaTest * factor;
            });
            mesh.material = Array.isArray(original)
              ? copy.materials
              : copy.materials[0];
            mesh.castShadow = false;
            restore.push(() => {
              mesh.material = original;
              mesh.castShadow = castShadow;
            });
          });
        });
      }
      draw();
    } finally {
      for (const reset of restore.reverse()) reset();
      for (const [mesh, copy] of this.copies) {
        if (used.has(mesh)) continue;
        copy.materials.forEach((material) => material.dispose());
        this.copies.delete(mesh);
      }
    }
  }

  dispose() {
    for (const copy of this.copies.values())
      copy.materials.forEach((material) => material.dispose());
    this.copies.clear();
  }
}
