"use client";
import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { PanoramaBackground } from "@camera-path/scene-runtime/viewport/panorama-background";
import { useCallback, useLayoutEffect, useMemo } from "react";
import { resolveSceneObjectTransforms } from "./resolve-scene-object-transforms";
import { SceneClouds } from "./scene-clouds";
import { SceneLightsContent } from "./scene-lights-content";

export function ViewerScene() {
  const { viewer } = useSceneServices();
  if (!viewer) throw new Error("Viewer scene services are required.");
  const { objects, expectAssets, assetReady, assetLoading, assetError } =
    viewer;
  const clouds = useMemo(
    () => objects.filter((object) => !object.light && !object.skybox),
    [objects],
  );
  const skybox = objects.find((object) => object.visible && object.skybox);
  const skyboxId = skybox?.id;
  useLayoutEffect(() => {
    const transforms = resolveSceneObjectTransforms(clouds);
    expectAssets([
      ...clouds
        .filter((object) => transforms.get(object.id)!.visible)
        .map((object) => object.id),
      ...(skyboxId ? [skyboxId] : []),
    ]);
  }, [clouds, expectAssets, skyboxId]);
  const skyboxReady = useCallback(() => {
    if (skyboxId) assetReady(skyboxId);
  }, [skyboxId, assetReady]);
  const skyboxError = useCallback(
    (error: Error) => {
      if (skyboxId) assetError(skyboxId, error);
    },
    [skyboxId, assetError],
  );
  return (
    <>
      {skybox && (
        <PanoramaBackground
          url={skybox.download_url}
          onReady={skyboxReady}
          onError={skyboxError}
        />
      )}
      <SceneClouds
        clouds={clouds}
        readOnly
        preview={null}
        placed={null}
        resourceKeyForCloud={() => undefined}
        interactive={false}
        surfaceEvents={{}}
        onReady={(id, surface) => assetReady(id, surface.bounds)}
        onLoading={assetLoading}
        onError={assetError}
      />
      <SceneLightsContent objects={objects} />
    </>
  );
}
