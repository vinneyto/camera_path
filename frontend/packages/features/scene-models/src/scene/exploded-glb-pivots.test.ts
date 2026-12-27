// @vitest-environment happy-dom
import { Box3, BoxGeometry, Mesh, MeshBasicMaterial, Vector3 } from "three";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { expect, it } from "vitest";
import type { SceneObject } from "@camera-path/types/api";
import { createSceneGroupScope } from "@camera-path/types/create-scene-group-scope";
import { explodedGroupOffsets } from "./exploded-group-offsets";
import { resolveExplodedGroup } from "./resolve-exploded-group";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";
import { transformSceneObjectBounds } from "./transform-scene-object-bounds";

function placement(id: string, origin: number, group = false): SceneObject {
  return {
    id,
    name: id,
    project_id: "fixture",
    sort_order: 0,
    parent_id: group ? null : "group",
    group,
    visible: true,
    position: [origin, 0, 0],
    quaternion: [0, 0, 0, 1],
    scale: [1, 1, 1],
    format: group ? null : "glb",
    download_url: null,
    library_asset_id: null,
    library_asset_file_id: null,
    primitive: null,
  };
}

async function assembledLayout(origins: [number, number]) {
  const objects = [
    placement("group", 0, true),
    placement("left", origins[0]),
    placement("right", origins[1]),
  ];
  const assembled = resolveSceneObjectTransforms(objects);
  const bounds = Object.fromEntries(
    await Promise.all(
      ["left", "right"].map(async (id, index) => {
        const x = index === 0 ? -1 : 1;
        // Encode the displacement into vertex bytes, not a glTF node transform.
        // All four assets traverse the actual binary glTF writer and decoder.
        const geometry = new BoxGeometry(2, 2, 2).translate(
          x - origins[index],
          0,
          0,
        );
        const material = new MeshBasicMaterial();
        try {
          const bytes = await new GLTFExporter().parseAsync(
            new Mesh(geometry, material),
            { binary: true },
          );
          if (!(bytes instanceof ArrayBuffer))
            throw new Error("Expected a binary GLB");
          const model = await new GLTFLoader().parseAsync(bytes, "");
          const box = new Box3().setFromObject(model.scene);
          return [
            id,
            transformSceneObjectBounds(
              {
                min: box.min.toArray(),
                max: box.max.toArray(),
                center: box.getCenter(new Vector3()).toArray(),
                radius: Math.sqrt(3),
              },
              assembled.get(id)!.matrix,
            ),
          ] as const;
        } finally {
          geometry.dispose();
          material.dispose();
        }
      }),
    ),
  );
  return {
    bounds,
    layout: resolveExplodedGroup(
      objects,
      createSceneGroupScope(objects, ["group"]),
      bounds,
    )!,
  };
}

it("spreads touching, pivot-equivalent binary GLBs equally after a 2 m drag", async () => {
  const [baked, centered] = await Promise.all([
    assembledLayout([0, 0]),
    assembledLayout([-1, 1]),
  ]);
  expect(baked.bounds).toEqual(centered.bounds);
  const translations = ({ layout }: typeof baked) => {
    const offsets = explodedGroupOffsets(layout, layout.center!, 2);
    return [offsets.get("left")?.x, offsets.get("right")?.x];
  };
  expect(translations(centered)).toEqual([-2, 2]);
  expect(translations(baked)).toEqual(translations(centered));
});
