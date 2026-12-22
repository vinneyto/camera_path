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

const MESSAGE_ID = "scene.skybox";

type PanoramaLoad = {
  status: "loading" | "ready" | "failed";
  texture?: Texture;
};

export function PanoramaBackground({
  url,
  presentation,
  preparing,
  retry,
  visible = true,
  onReady,
  onError,
}: {
  url: string | null;
  presentation?: object;
  preparing?: object;
  retry?: object;
  visible?: boolean;
  onReady?: () => void;
  onError?: (error: Error) => void;
}) {
  const scene = useThree((state) => state.scene);
  const registerBackground = useOptionalRenderPipeline()?.registerBackground;
  const { setMessage } = useViewportServices();
  const sync = useRef<(retry: object | undefined) => void>(null);
  const isVisible = useEffectEvent(() => visible);
  const ready = useEffectEvent(() => onReady?.());
  const fail = useEffectEvent(() => {
    if (onError) onError(new Error("Skybox image unavailable."));
    else
      setMessage(MESSAGE_ID, {
        text: "Skybox image unavailable. Showing the default background.",
        error: true,
        aboveTimeline: true,
      });
  });
  useLayoutEffect(() => {
    let load: PanoramaLoad | undefined;
    let lastRetry: object | undefined;
    let detach: (() => void) | undefined;
    function syncBackground() {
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
      ready();
    }
    function startLoad() {
      const previous = load;
      const attempt: PanoramaLoad = { status: "loading" };
      load = attempt;
      previous?.texture?.dispose();

      function reportFailure() {
        if (load !== attempt || attempt.status !== "loading") return;
        attempt.status = "failed";
        fail();
      }
      if (!url) return reportFailure();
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
          syncBackground();
        },
        undefined,
        reportFailure,
      );
    }
    sync.current = (retry) => {
      // Consuming a retry does not disturb an attached or in-flight texture.
      const retryFailed =
        retry && retry !== lastRetry && load?.status === "failed";
      if (retry) lastRetry = retry;
      if (!load || retryFailed) startLoad();
      else syncBackground();
    };
    return () => {
      const texture = load?.texture;
      load = undefined;
      sync.current = null;
      detach?.();
      texture?.dispose();
      setMessage(MESSAGE_ID, null);
    };
  }, [registerBackground, scene, setMessage, url]);
  useLayoutEffect(() => {
    sync.current?.(preparing ? retry : undefined);
  }, [
    presentation,
    preparing,
    registerBackground,
    retry,
    scene,
    setMessage,
    url,
    visible,
  ]);
  return null;
}
