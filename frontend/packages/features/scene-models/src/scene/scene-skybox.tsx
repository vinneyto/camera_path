"use client";

import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { PanoramaBackground } from "@camera-path/scene-runtime/viewport/panorama-background";

export function SceneSkybox() {
  const {
    renderObjects,
    reviewAfter,
    capturePresentation,
    applyHandoff,
    failReview,
    reportPresentationPanorama,
  } = useSceneServices();
  const presentation = reviewAfter ?? capturePresentation;
  const skybox = renderObjects?.find(
    (object) => object.skybox && object.visible,
  );
  const successor = applyHandoff?.successor;
  const incoming = applyHandoff?.successorObjects?.find(
    (object) => object.skybox && object.visible,
  );
  const key = ({
    id,
    library_asset_id,
    library_asset_file_id,
    download_url,
  }: NonNullable<typeof skybox>) =>
    JSON.stringify([id, library_asset_id, library_asset_file_id, download_url]);
  const same = skybox && incoming && key(skybox) === key(incoming);
  return [
    ...(skybox ? [{ object: skybox, visible: true, staged: same }] : []),
    ...(incoming && !same
      ? [{ object: incoming, visible: false, staged: true }]
      : []),
  ].map(({ object, visible, staged }) => (
    <PanoramaBackground
      key={key(object)}
      url={object.download_url}
      visible={visible}
      presentation={visible ? presentation : undefined}
      preparing={staged ? successor : undefined}
      retry={staged ? applyHandoff?.assetRetry : undefined}
      onReady={() => {
        if (visible && presentation) reportPresentationPanorama?.(presentation);
        if (staged && successor) reportPresentationPanorama?.(successor);
      }}
      onError={
        reviewAfter || staged
          ? (error) => {
              if (visible && reviewAfter)
                failReview?.(reviewAfter, error, object);
              if (staged && successor) failReview?.(successor, error, object);
            }
          : undefined
      }
    />
  ));
}
