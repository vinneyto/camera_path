"use client";

import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { PanoramaBackground } from "@camera-path/scene-runtime/viewport/panorama-background";

export function SceneSkybox() {
  const {
    renderObjects,
    reviewAfter,
    capturePresentation,
    failReview,
    reportPresentationPanorama,
  } = useSceneServices();
  const presentation = reviewAfter ?? capturePresentation;
  const skybox = renderObjects?.find(
    (object) => object.skybox && object.visible,
  );
  return skybox ? (
    <PanoramaBackground
      url={skybox.download_url}
      presentation={presentation}
      onReady={
        presentation && (() => reportPresentationPanorama?.(presentation))
      }
      onError={
        reviewAfter && ((error) => failReview?.(reviewAfter, error, skybox))
      }
    />
  ) : null;
}
