import type { ScenePresentation } from "@camera-path/store/editor-store";

export function areSceneAssetsReady(
  presentation: ScenePresentation,
  ready: Readonly<Record<string, unknown>>,
  panoramaReady: boolean,
) {
  const objects = new Map(
    presentation.objects.map((object) => [object.id, object]),
  );
  return presentation.objects.every((object) => {
    if (!object.visible || object.light || object.group) return true;
    if (object.skybox) return panoramaReady;
    for (let id = object.parent_id; id !== null;) {
      const parent = objects.get(id);
      if (!parent?.visible) return true;
      id = parent.parent_id;
    }
    return Object.hasOwn(ready, object.id);
  });
}
