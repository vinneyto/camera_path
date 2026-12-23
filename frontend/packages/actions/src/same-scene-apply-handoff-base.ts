import type { SceneReviewBase } from "@camera-path/store/editor-store";

export function sameSceneApplyHandoffBase(
  previous: SceneReviewBase | null | undefined,
  current: SceneReviewBase | null | undefined,
) {
  if (!previous || !current || previous.etag !== current.etag) return false;
  if (previous.objects === current.objects) return true;
  // Lease issuance, including a temporarily missing lease, isn't a saved
  // scene change. Unlike ordinary preview invalidation, compare every field
  // except this transport detail; the renderer still owns asset readiness.
  const savedFields = (base: SceneReviewBase) =>
    JSON.stringify(
      base.objects.map((object) => ({ ...object, download_url: undefined })),
    );
  return savedFields(previous) === savedFields(current);
}
