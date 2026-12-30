import type { ScenePresentation } from "@camera-path/store/editor-store";
import { resolveViewportTimelineVisibility } from "@camera-path/scene-runtime/viewport/resolve-viewport-timeline-visibility";

export function areSceneAssetsReady(
  presentation: ScenePresentation,
  ready: Readonly<Record<string, unknown>>,
  panoramaReady: boolean,
  visibility?: ReadonlyMap<string, boolean>,
) {
  const effective =
    visibility ?? resolveViewportTimelineVisibility(presentation.objects);
  return presentation.objects.every((object) => {
    if (object.light || object.group) return true;
    if (object.skybox)
      return effective.get(object.id) === false || panoramaReady;
    return (
      effective.get(object.id) === false || Object.hasOwn(ready, object.id)
    );
  });
}
