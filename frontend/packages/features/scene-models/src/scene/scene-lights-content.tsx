"use client";
import type { SceneObject } from "@camera-path/types/api";
import { Vector3 } from "three";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { mergeSurfaceBounds } from "../lib/merge-surface-bounds";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";
import { SceneDirectionalLight } from "./scene-directional-light";
import { ScenePointLight } from "./scene-point-light";
import { offsetWorldMatrix } from "./offset-world-matrix";

export function SceneLightsContent({
  objects,
  explodedOffsets,
}: {
  objects: readonly SceneObject[];
  explodedOffsets?: ReadonlyMap<string, Vector3>;
}) {
  const { surfaceBounds, renderedSurfaceBounds = surfaceBounds } =
    useSceneServices();
  const lights = objects.filter((object) => object.visible && object.light);
  const hasShadowLight = lights.some(
    ({ light }) => light && light.type !== "ambient" && light.cast_shadow,
  );
  const transforms =
    hasShadowLight || lights.some(({ light }) => light?.type === "point")
      ? resolveSceneObjectTransforms(objects)
      : null;
  // Fit to the rendered meshes, including Library models without stored bounds.
  const bounds =
    hasShadowLight && transforms
      ? mergeSurfaceBounds(
          objects.flatMap((object) => {
            const surface = renderedSurfaceBounds[object.id];
            const offset = explodedOffsets?.get(object.id);
            return surface &&
              (object.primitive || object.format === "glb") &&
              transforms.get(object.id)?.visible
              ? [
                  offset
                    ? {
                        center: new Vector3(...surface.center)
                          .add(offset)
                          .toArray(),
                        radius: surface.radius,
                        min:
                          surface.min &&
                          new Vector3(...surface.min).add(offset).toArray(),
                        max:
                          surface.max &&
                          new Vector3(...surface.max).add(offset).toArray(),
                      }
                    : surface,
                ]
              : [];
          }),
        )
      : null;
  return lights.map(({ id, name, light }) => {
    if (!light) return null;
    switch (light.type) {
      case "ambient":
        return (
          <ambientLight
            key={id}
            name={name}
            color={light.color}
            intensity={light.intensity}
          />
        );
      case "point": {
        const transform = transforms?.get(id);
        if (!transform?.visible) return null;
        // Recreate only this renderer light on a shadow toggle; R3F disposes its old map.
        return (
          <ScenePointLight
            key={`${id}:${light.cast_shadow}`}
            name={name}
            light={light}
            position={new Vector3()
              .setFromMatrixPosition(
                offsetWorldMatrix(transform.matrix, explodedOffsets?.get(id)),
              )
              .toArray()}
            bounds={bounds}
          />
        );
      }
      case "directional":
        return (
          <SceneDirectionalLight
            key={`${id}:${light.cast_shadow}`}
            name={name}
            light={light}
            bounds={bounds}
          />
        );
    }
  });
}
