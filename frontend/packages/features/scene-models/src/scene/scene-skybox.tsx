"use client";

import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { PanoramaBackground } from "@camera-path/scene-runtime/viewport/panorama-background";

export function SceneSkybox() {
  const { renderObjects, reviewAfter, failReview } = useSceneServices();
  const skybox = renderObjects?.find(
    (object) => object.skybox && object.visible,
  );
  return skybox ? (
    <PanoramaBackground
      url={skybox.download_url}
      onError={reviewAfter && ((error) => failReview?.(reviewAfter, error))}
    />
  ) : null;
}
