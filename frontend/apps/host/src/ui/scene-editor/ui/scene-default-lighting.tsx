import type { SceneObject } from "@camera-path/types/api";
import type { ViewportTimelineSource } from "@camera-path/scene-runtime/viewport/viewport-timeline-frame";
import { TimelineDefaultLights } from "@camera-path/scene-runtime/viewport/timeline-default-lights";
import { hasVisibleSceneLights } from "@camera-path/types/has-visible-scene-lights";
import { SCENE_DIRECTIONAL_LIGHT_POSITION } from "../constants";
import { selectSceneLighting } from "../selectors/select-scene-lighting";

export function SceneDefaultLighting({
  dark,
  renderObjects,
  visibilitySource,
}: {
  dark: boolean;
  renderObjects?: readonly SceneObject[];
  visibilitySource?: ViewportTimelineSource;
}) {
  const lighting = selectSceneLighting(dark);
  const hasCustomLighting = hasVisibleSceneLights(renderObjects);
  return (
    <>
      {visibilitySource?.tracks.some(
        ({ target }) => target.kind === "light",
      ) ? (
        <TimelineDefaultLights
          authoredVisible={!hasCustomLighting}
          lightIds={(renderObjects ?? [])
            .filter(({ light }) => light)
            .map(({ id }) => id)}
          ambient={lighting.ambient}
          directional={lighting.directional}
          direction={SCENE_DIRECTIONAL_LIGHT_POSITION}
        />
      ) : (
        !hasCustomLighting && (
          <>
            <ambientLight intensity={lighting.ambient} />
            {/* Legacy project meshes did not cast or receive shadows. */}
            <directionalLight
              intensity={lighting.directional}
              position={SCENE_DIRECTIONAL_LIGHT_POSITION}
            />
          </>
        )
      )}
    </>
  );
}
