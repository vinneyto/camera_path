"use client";

import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { PanoramaBackground } from "@camera-path/scene-runtime/viewport/panorama-background";

export function SceneSkybox() {
  const { renderObjects, reviewAfter, failReview, reportReviewPanorama } =
    useSceneServices();
  const skybox = renderObjects?.find(
    (object) => object.skybox && object.visible,
  );
  return skybox ? (
    <PanoramaBackground
      url={skybox.download_url}
      presentation={reviewAfter}
      onReady={reviewAfter && (() => reportReviewPanorama?.(reviewAfter))}
      onError={
        reviewAfter && ((error) => failReview?.(reviewAfter, error, skybox))
      }
    />
  ) : null;
}
