"use client";
import type { SceneObject } from "@camera-path/types/api";
import { Vector3 } from "three";
import { TimelineVisibilityGroup } from "@camera-path/scene-runtime/viewport/timeline-visibility-group";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { mergeSurfaceBounds } from "../lib/merge-surface-bounds";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";
import { SceneDirectionalLight } from "./scene-directional-light";
import { ScenePointLight } from "./scene-point-light";

export function SceneLightsContent({
  objects,
}: {
  objects: readonly SceneObject[];
}) {
  const {
    surfaceBounds,
    renderedSurfaceBounds = surfaceBounds,
    timelineVisibility,
    timelineLightIds,
  } = useSceneServices();
  // Own authored visibility is a hard gate, separate from inherited visibility.
  const lights = objects.filter(
    (object) =>
      object.light && (object.visible || timelineLightIds?.has(object.id)),
  );
  const hasShadowLight = lights.some(
    ({ light }) => light && light.type !== "ambient" && light.cast_shadow,
  );
  const transforms =
    hasShadowLight || lights.some(({ light }) => light?.type === "point")
      ? resolveSceneObjectTransforms(objects)
      : null;
  // Fit to assembled geometry, including Library models without stored bounds.
  // Inspection offsets must not move authored lights or refit shared shadows.
  const bounds =
    hasShadowLight && transforms
      ? mergeSurfaceBounds(
          objects.flatMap((object) => {
            const surface = renderedSurfaceBounds[object.id];
            return surface &&
              (object.primitive || object.format === "glb") &&
              transforms.get(object.id)?.visible
              ? [surface]
              : [];
          }),
        )
      : null;
  return lights.map(({ id, name, light, visible, parent_id }) => {
    const authoredVisible = transforms?.get(id)?.visible ?? visible;
    if (!light) return null;
    switch (light.type) {
      case "ambient":
        return (
          <TimelineVisibilityGroup
            key={id}
            id={id}
            authoredVisible={authoredVisible}
          >
            <ambientLight
              name={name}
              color={light.color}
              intensity={light.intensity}
            />
          </TimelineVisibilityGroup>
        );
      case "point": {
        const transform = transforms?.get(id);
        // The viewport resolves the displayed branch; draft groups can still
        // inherit an unchanged ancestor's keys.
        const timelineLightId =
          timelineVisibility &&
          (parent_id !== null || timelineLightIds?.has(id))
            ? id
            : null;
        if (!transform || (!transform.visible && timelineLightId === null))
          return null;
        // Recreate only this renderer light on a shadow toggle; R3F disposes its old map.
        return (
          <ScenePointLight
            key={`${id}:${light.cast_shadow}`}
            name={name}
            light={light}
            authoredVisible={transform.visible}
            timelineLightId={timelineLightId}
            position={new Vector3()
              .setFromMatrixPosition(transform.matrix)
              .toArray()}
            bounds={bounds}
          />
        );
      }
      case "directional":
        return (
          <TimelineVisibilityGroup
            key={`${id}:${light.cast_shadow}`}
            id={id}
            authoredVisible={authoredVisible}
          >
            <SceneDirectionalLight name={name} light={light} bounds={bounds} />
          </TimelineVisibilityGroup>
        );
    }
  });
}
