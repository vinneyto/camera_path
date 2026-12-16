"use client";

import { useSceneModels } from "@camera-path/api/resources";
import { PanoramaBackground } from "@camera-path/scene-runtime/viewport/panorama-background";

export function SceneSkybox() {
  const query = useSceneModels();
  const skybox = query.data?.data.find(
    (object) => object.skybox && object.visible,
  );
  return skybox ? <PanoramaBackground url={skybox.download_url} /> : null;
}
