"use client";
import type { SceneObject } from "@camera-path/types/api";
import type { SceneSurfaceBounds } from "@camera-path/scene-runtime/surface";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { mergeSurfaceBounds } from "../lib/merge-surface-bounds";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";
import { SceneDirectionalLight } from "./scene-directional-light";
import { ScenePointLight } from "./scene-point-light";

export function SceneLightsContent({
  objects,
  previewBounds,
}: {
  objects: SceneObject[];
  previewBounds?: Readonly<Record<string, SceneSurfaceBounds>>;
}) {
  const services = useSceneServices();
  const surfaceBounds = previewBounds ?? services.surfaceBounds;
  const lights = objects.filter((object) => object.visible && object.light);
  const hasShadowLight = lights.some(
    ({ light }) => light && light.type !== "ambient" && light.cast_shadow,
  );
  const transforms = hasShadowLight
    ? resolveSceneObjectTransforms(objects)
    : null;
  // Fit to the rendered meshes, including Library models without stored bounds.
  const bounds = transforms
    ? mergeSurfaceBounds(
        objects.flatMap((object) => {
          const surface = surfaceBounds[object.id];
          return surface &&
            (object.primitive || object.format === "glb") &&
            transforms.get(object.id)?.visible
            ? [surface]
            : [];
        }),
      )
    : null;
  return lights.map(({ id, name, light, position }) => {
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
      case "point":
        // Recreate only this renderer light on a shadow toggle; R3F disposes its old map.
        return (
          <ScenePointLight
            key={`${id}:${light.cast_shadow}`}
            name={name}
            light={light}
            position={position}
            bounds={bounds}
          />
        );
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
