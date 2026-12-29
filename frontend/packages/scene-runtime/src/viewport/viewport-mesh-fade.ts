import { Mesh, Vector3, type Camera, type Material, type Scene } from "three";
import type { GaussianRenderingBackend } from "../surface/model/gaussian-rendering-backend";
import type { ViewportFadeMaterial } from "../surface/model/viewport-fade-material";
import { viewportTimelinePlacements } from "./viewport-timeline-placements";

/** Drawing borrows independent materials. The live graph and pick bindings keep their originals. */
export class ViewportMeshFade {
  private copies = new Map<
    Mesh,
    { originals: Material[]; fades: ViewportFadeMaterial[] }
  >();

  constructor(private readonly backend: GaussianRenderingBackend) {}

  draw(
    scene: Scene,
    camera: Camera,
    factors: ReadonlyMap<string, number> | undefined,
    draw: () => void,
  ) {
    const restore: Array<() => void> = [];
    const used = new Set<Mesh>();
    const opaqueFades: Mesh[] = [];
    let transmissionPass = false;
    let highestOrder = 0;
    if (factors?.size && this.backend.fadeInOpaqueTransmissionPass) {
      scene.traverseVisible((object) => {
        if (!(object instanceof Mesh)) return;
        highestOrder = Math.max(highestOrder, object.renderOrder);
        const materials: Material[] = Array.isArray(object.material)
          ? object.material
          : [object.material];
        transmissionPass ||= materials.some(
          (material) =>
            "transmission" in material &&
            Number(material.transmission) > 0 &&
            material.visible,
        );
      });
    }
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
            const renderOrder = mesh.renderOrder;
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
              copy?.fades.forEach(({ material }) => material.dispose());
              copy = {
                originals: [...originals],
                fades: originals.map((source) => this.createFade(source)),
              };
              this.copies.set(mesh, copy);
            }
            used.add(mesh);
            copy.fades.forEach((fade) => fade.apply(factor, transmissionPass));
            const materials = copy.fades.map(({ material }) => material);
            mesh.material = Array.isArray(original) ? materials : materials[0];
            mesh.castShadow = false;
            if (
              transmissionPass &&
              materials.some((material) => !material.transparent)
            )
              opaqueFades.push(mesh);
            restore.push(() => {
              mesh.material = original;
              mesh.castShadow = castShadow;
              mesh.renderOrder = renderOrder;
            });
          });
        });
      }
      if (opaqueFades.length) {
        camera.updateMatrixWorld();
        const position = new Vector3();
        const layers = opaqueFades.map((mesh) => ({
          mesh,
          depth: position
            .setFromMatrixPosition(mesh.matrixWorld)
            .applyMatrix4(camera.matrixWorldInverse).z,
        }));
        // Draw borrowed opaque materials after the saved opaque background,
        // back to front, in the main pass and the transmission prepass.
        layers.sort((left, right) => left.depth - right.depth);
        layers.forEach(({ mesh }, i) => {
          mesh.renderOrder = highestOrder + i + 1;
        });
      }
      draw();
    } finally {
      for (const reset of restore.reverse()) reset();
      for (const [mesh, copy] of this.copies) {
        if (used.has(mesh)) continue;
        copy.fades.forEach(({ material }) => material.dispose());
        this.copies.delete(mesh);
      }
    }
  }

  dispose() {
    for (const copy of this.copies.values())
      copy.fades.forEach(({ material }) => material.dispose());
    this.copies.clear();
  }

  private createFade(authored: Material): ViewportFadeMaterial {
    const opaque =
      !authored.transparent &&
      this.backend.createViewportFadeMaterial?.(authored);
    if (opaque) return opaque;
    const material = authored.clone();
    return {
      material,
      apply(factor) {
        material.copy(authored);
        material.transparent = true;
        material.depthWrite = false;
        material.opacity = authored.opacity * factor;
        material.alphaTest = authored.alphaTest * factor;
      },
    };
  }
}
