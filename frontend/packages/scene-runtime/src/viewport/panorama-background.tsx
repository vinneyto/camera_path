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
import { useViewportServices } from "./viewport-provider";
import { useOptionalSceneServices } from "./scene-services-provider";

const MESSAGE_ID = "scene.skybox";
const UNAVAILABLE = "Skybox image unavailable.";

type PanoramaLoad = {
  url: string | null;
  status: "loading" | "ready" | "failed";
  texture?: Texture;
  settle?: (ready: boolean) => void;
  notifiedSuccessors?: WeakSet<object>;
};

export function PanoramaBackground({
  url,
  presentation,
  preparing,
  retry,
  visible = true,
  onReady,
  onError,
  onPreparingError,
}: {
  url: string | null;
  presentation?: object;
  preparing?: object;
  retry?: object;
  visible?: boolean;
  onReady?: () => void | (() => void);
  onError?: (error: Error) => void;
  onPreparingError?: (error: Error) => void;
}) {
  const scene = useThree((state) => state.scene);
  const registerBackground = useOptionalRenderPipeline()?.registerBackground;
  const { setMessage } = useViewportServices();
  const beginAssetLoad = useOptionalSceneServices()?.beginAssetLoad;
  const lifecycle = useRef<{
    updateLease: (retry: object | undefined) => void;
    syncBackground: () => void;
  }>(null);
  const downloadUrl = useEffectEvent(() => url);
  const claimLoad = useEffectEvent((url: string) => beginAssetLoad?.(url));
  const isVisible = useEffectEvent(() => visible);
  const ready = useEffectEvent(() => onReady?.());
  const fail = useEffectEvent(() => {
    if (onError) onError(new Error(UNAVAILABLE));
    else if (!onPreparingError) {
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
          const previous = scene.background;
          scene.background = panorama;
          detach = () => {
            if (scene.background === panorama) scene.background = previous;
          };
        }
      }
      releaseReady?.();
      releaseReady = ready();
    }
    function startLoad(url: string | null) {
      const previous = load;
      const attempt: PanoramaLoad = { url, status: "loading" };
      load = attempt;
      previous?.settle?.(false);
      previous?.texture?.dispose();
      clearError?.();
      clearError = undefined;

      function reportFailure() {
        if (load !== attempt || attempt.status !== "loading") return;
        attempt.status = "failed";
        attempt.settle?.(false);
        const latest = downloadUrl();
        // Let an in-flight lease finish. Only a failure needs the newer URL.
        if (latest && latest !== url) startLoad(latest);
        else {
          clearError = fail();
          reportPreparingFailure(attempt);
        }
      }
      if (!url) return reportFailure();
      const settle = claimLoad(url);
      if (settle === false) return reportFailure();
      attempt.settle = settle;
      attempt.texture = new TextureLoader().load(
        url,
        (loaded) => {
          if (load !== attempt || attempt.status !== "loading") return;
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
          attempt.settle?.(true);
          syncBackground();
        },
        undefined,
        reportFailure,
      );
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
    };
    return () => {
      const texture = load?.texture;
      load?.settle?.(false);
      load = undefined;
      lifecycle.current = null;
      detach?.();
      releaseReady?.();
      texture?.dispose();
      clearError?.();
    };
  }, [registerBackground, scene]);
  useLayoutEffect(() => {
    lifecycle.current?.updateLease(retry);
  }, [registerBackground, retry, scene, url]);
  useLayoutEffect(() => {
    lifecycle.current?.syncBackground();
  }, [presentation, preparing, registerBackground, scene, visible]);
  return null;
}
