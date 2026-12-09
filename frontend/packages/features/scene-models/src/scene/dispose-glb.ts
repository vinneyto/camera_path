import {
  Line,
  Mesh,
  Points,
  SkinnedMesh,
  Texture,
  type BufferGeometry,
  type Material,
  type Skeleton,
} from "three";
import type { GLTF } from "three/addons/loaders/GLTFLoader.js";

export function disposeGlb(gltf: GLTF) {
  const geometries = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  const textures = new Set<Texture>();
  const skeletons = new Set<Skeleton>();
  const images = new Set<ImageBitmap>();
  for (const scene of gltf.scenes) {
    scene.traverse((node) => {
      if (node instanceof SkinnedMesh) skeletons.add(node.skeleton);
      if (
        node instanceof Mesh ||
        node instanceof Line ||
        node instanceof Points
      ) {
        geometries.add(node.geometry);
        for (const material of [node.material].flat()) materials.add(material);
      }
    });
  }
  for (const material of materials) {
    for (const value of Object.values(material)) {
      if (value instanceof Texture) textures.add(value);
    }
    material.dispose();
  }
  for (const texture of textures) {
    if (
      typeof ImageBitmap !== "undefined" &&
      texture.image instanceof ImageBitmap
    ) {
      images.add(texture.image);
    }
    texture.dispose();
  }
  for (const image of images) image.close();
  for (const geometry of geometries) geometry.dispose();
  for (const skeleton of skeletons) skeleton.dispose();
}
