"use client";

import { useSceneServices } from "@camera-path/scene-runtime/viewport/scene-services-provider";
import { PanoramaBackground } from "@camera-path/scene-runtime/viewport/panorama-background";

export function SceneSkybox() {
  const {
    panorama,
    reviewAfter,
    capturePresentation,
    applyHandoff,
    failReview,
    reportPresentationPanorama,
  } = useSceneServices();
  const presentation = reviewAfter ?? capturePresentation;
  const successor = applyHandoff?.successor;
  const incoming = applyHandoff?.successorPanorama;
  const shared = incoming && panorama?.owner === incoming.owner;
  return [
    ...(panorama
      ? [
          {
            panorama: shared ? incoming : panorama,
            visible: true,
            staged: shared,
          },
        ]
      : []),
    ...(incoming && !shared
      ? [{ panorama: incoming, visible: false, staged: true }]
      : []),
  ].map(({ panorama: { object, owner, isPreview }, visible, staged }) => (
    <PanoramaBackground
      key={owner}
      url={object.download_url}
      timelineTargetId={visible ? object.id : undefined}
      authoredVisible={object.visible}
      visible={visible}
      presentation={visible ? presentation : undefined}
      preparing={staged ? successor : undefined}
      retry={staged ? applyHandoff?.assetRetry : undefined}
      onReady={() => {
        const shown = visible && presentation;
        const preparing = staged && successor;
        const releaseShown =
          shown && reportPresentationPanorama?.(shown, owner);
        const releasePreparing =
          preparing &&
          preparing !== shown &&
          reportPresentationPanorama?.(preparing, owner);
        return () => {
          if (releaseShown) releaseShown();
          if (releasePreparing) releasePreparing();
        };
      }}
      onError={
        // A saved panorama still reports readiness for the reviewed frame,
        // but only a proposal-owned panorama routes failures to the draft.
        visible && isPreview && reviewAfter
          ? (error) => failReview?.(reviewAfter, error, object)
          : undefined
      }
      onPreparingError={
        staged && successor
          ? (error) => failReview?.(successor, error, object)
          : undefined
      }
    />
  ));
}
