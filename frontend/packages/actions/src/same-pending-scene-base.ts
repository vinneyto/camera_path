import type { SceneReviewBase } from "@camera-path/store/editor-store";
import { sameViewportAppearance } from "@camera-path/types/same-viewport-appearance";

export function samePendingSceneBase(
  previous: SceneReviewBase | null | undefined,
  current: SceneReviewBase | null | undefined,
) {
  if (!previous || !current || previous.etag !== current.etag) return false;
  if (!sameViewportAppearance(previous.appearance, current.appearance))
    return false;
  if (previous.objects === current.objects) return true;
  // Require the same strong revision and exact saved scene fields. Only the
  // value of a valid download URL can vary without changing this snapshot.
  const fields = (base: SceneReviewBase) =>
    JSON.stringify(
      base.objects.map((object) => ({
        ...object,
        download_url: Boolean(object.download_url),
      })),
    );
  return fields(previous) === fields(current);
}
