"use client";

import { useOptionalRenderPipeline } from "@camera-path/render-pipeline";
import { useThree } from "@react-three/fiber";
import { useEffectEvent, useLayoutEffect, useRef } from "react";
import {
  EquirectangularReflectionMapping,
  SRGBColorSpace,
  TextureLoader,
  type Texture,
} from "three";
import { viewportTimelineBackgrounds } from "./with-viewport-timeline-visibility-dependents";
import { useViewportServices } from "./viewport-provider";
import { useOptionalSceneServices } from "./scene-services-provider";

const MESSAGE_ID = "scene.skybox";
const UNAVAILABLE = "Skybox image unavailable.";

type PanoramaLoad = {
  url: string | null;
  status: "loading" | "ready" | "failed";
  texture?: Texture;
  cleanup?: () => void;
  notifiedSuccessors?: WeakSet<object>;
};

export function PanoramaBackground({
  url,
  presentation,
  preparing,
  retry,
  visible = true,
  timelineTargetId,
  authoredVisible = true,
  onReady,
  onError,
  onPreparingError,
}: {
  url: string | null;
  presentation?: object;
  preparing?: object;
  retry?: object;
  visible?: boolean;
  timelineTargetId?: string;
  authoredVisible?: boolean;
  onReady?: () => void | (() => void);
  onError?: (error: Error) => void;
  onPreparingError?: (error: Error) => void;
}) {
  const scene = useThree((state) => state.scene);
  const pipeline = useOptionalRenderPipeline();
  const registerBackground = pipeline?.registerBackground;
  const setBackgroundVisibility = pipeline?.setBackgroundVisibility;
  const { setMessage } = useViewportServices();
  const services = useOptionalSceneServices();
  const readPublicAsset = services?.readPublicAsset;
  const authorization = url
    ? services?.publicAssetAuthorization?.(url)
    : undefined;
  const lifecycle = useRef<{
    updateLease: (retry: object | undefined) => void;
    syncBackground: () => void;
    showTimeline: (visible: boolean) => void;
  }>(null);
  const downloadUrl = useEffectEvent(() => url);
  const acquirePublicFile = useEffectEvent((url: string, signal: AbortSignal) =>
    readPublicAsset?.(url, signal),
  );
  const isVisible = useEffectEvent(() => visible);
  const readAuthoredVisibility = useEffectEvent(() => authoredVisible);
  const ready = useEffectEvent(() => onReady?.());
  const fail = useEffectEvent(() => {
    if (onError) onError(new Error(UNAVAILABLE));
    else if (visible) {
      setMessage(MESSAGE_ID, {
        text: "Skybox image unavailable. Showing the default background.",
        error: true,
        aboveTimeline: true,
      });
      return () => setMessage(MESSAGE_ID, null);
    }
  });
  const reportPreparingFailure = useEffectEvent((attempt: PanoramaLoad) => {
    if (
      !preparing ||
      !onPreparingError ||
      attempt.notifiedSuccessors?.has(preparing)
    )
      return;
    (attempt.notifiedSuccessors ??= new WeakSet()).add(preparing);
    onPreparingError(new Error(UNAVAILABLE));
  });
  useLayoutEffect(() => {
    let load: PanoramaLoad | undefined;
    let lastRetry: object | undefined;
    let detach: (() => void) | undefined;
    let releaseReady: void | (() => void);
    let clearError: void | (() => void);
    let previousBackground: typeof scene.background;
    function showTimeline(shown: boolean) {
      const texture = load?.status === "ready" ? load.texture : undefined;
      if (!texture || !detach) return;
      if (registerBackground) setBackgroundVisibility?.(shown);
      else if (shown) scene.background = texture;
      else if (scene.background === texture)
        scene.background = previousBackground;
    }
    function syncBackground() {
      // The same mounted owner can join a successor after its load failed.
      // Replay that result only to the successor, not to the held display.
      if (load?.status === "failed") {
        reportPreparingFailure(load);
        return;
      }
      const panorama = load?.status === "ready" ? load.texture : undefined;
      if (!panorama) return;
      if (!isVisible()) {
        detach?.();
        detach = undefined;
      } else if (!detach) {
        if (registerBackground) detach = registerBackground(panorama);
        else {
          previousBackground = scene.background;
          scene.background = panorama;
          detach = () => {
            if (scene.background === panorama)
              scene.background = previousBackground;
          };
        }
      }
      if (isVisible()) showTimeline(readAuthoredVisibility());
      releaseReady?.();
      releaseReady = ready();
    }
    function startLoad(url: string | null) {
      const previous = load;
      const attempt: PanoramaLoad = { url, status: "loading" };
      load = attempt;
      previous?.cleanup?.();
      previous?.texture?.dispose();
      clearError?.();
      clearError = undefined;

      function reportFailure() {
        if (load !== attempt || attempt.status !== "loading") return;
        attempt.status = "failed";
        const latest = downloadUrl();
        // Let an in-flight lease finish. Only a failure needs the newer URL.
        if (latest && latest !== url) startLoad(latest);
        else {
          clearError = fail();
          reportPreparingFailure(attempt);
        }
      }
      if (!url) return reportFailure();
      const controller = new AbortController();
      const publicFile = acquirePublicFile(url, controller.signal);
      let blobUrl: string | undefined;
      const releaseUrl = () => {
        if (blobUrl) URL.revokeObjectURL(blobUrl);
        blobUrl = undefined;
      };
      const signal = publicFile?.signal ?? controller.signal;
      attempt.cleanup = () => {
        controller.abort();
        releaseUrl();
      };
      function loadTexture(source: string) {
        attempt.texture = new TextureLoader().load(
          source,
          (loaded) => {
            releaseUrl();
            if (
              load !== attempt ||
              attempt.status !== "loading" ||
              signal.aborted
            )
              return;
            const { naturalWidth, naturalHeight } = loaded.image;
            if (
              naturalHeight < 1 ||
              naturalWidth !== naturalHeight * 2 ||
              naturalWidth > 4096
            ) {
              reportFailure();
              return;
            }
            loaded.mapping = EquirectangularReflectionMapping;
            loaded.colorSpace = SRGBColorSpace;
            attempt.texture = loaded;
            attempt.status = "ready";
            syncBackground();
          },
          undefined,
          () => {
            releaseUrl();
            if (!signal.aborted) reportFailure();
          },
        );
      }
      if (publicFile) {
        // The acquired PNG already passed validation. Three only sees a local
        // blob URL, so opening the same preview cannot trigger another GET.
        void publicFile.promise
          .then((blob) => {
            if (signal.aborted) return;
            blobUrl = URL.createObjectURL(blob);
            loadTexture(blobUrl);
          })
          .catch(() => {
            releaseUrl();
            if (!signal.aborted) reportFailure();
          });
      } else loadTexture(url);
    }
    lifecycle.current = {
      updateLease: (retry) => {
        const latest = downloadUrl();
        // A recovery generation may reissue the very same URL. Consume it
        // even while healthy or loading, without replacing that texture.
        const retryFailed = retry && retry !== lastRetry;
        if (retry) lastRetry = retry;
        if (
          !load ||
          (load.status === "failed" &&
            (retryFailed || (latest && latest !== load.url)))
        )
          startLoad(latest);
      },
      syncBackground,
      showTimeline,
    };
    return () => {
      const texture = load?.texture;
      load?.cleanup?.();
      load = undefined;
      lifecycle.current = null;
      detach?.();
      releaseReady?.();
      texture?.dispose();
      clearError?.();
    };
  }, [registerBackground, setBackgroundVisibility, scene, authorization]);
  useLayoutEffect(() => {
    lifecycle.current?.updateLease(retry);
  }, [registerBackground, retry, scene, url, authorization]);
  useLayoutEffect(() => {
    lifecycle.current?.syncBackground();
  }, [
    presentation,
    preparing,
    registerBackground,
    scene,
    visible,
    authoredVisible,
  ]);
  useLayoutEffect(() => {
    if (!timelineTargetId) return;
    const binding = {
      id: timelineTargetId,
      authoredVisible,
      apply: (shown: boolean) => lifecycle.current?.showTimeline(shown),
    };
    viewportTimelineBackgrounds.set(scene, binding);
    return () => {
      if (viewportTimelineBackgrounds.get(scene) === binding)
        viewportTimelineBackgrounds.delete(scene);
    };
  }, [scene, timelineTargetId, authoredVisible]);
  return null;
}
