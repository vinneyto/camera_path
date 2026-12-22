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

export function PanoramaBackground({
  url,
  presentation,
  preparing,
  visible = true,
  onReady,
  onError,
}: {
  url: string | null;
  presentation?: object;
  preparing?: object;
  visible?: boolean;
  onReady?: () => void;
  onError?: (error: Error) => void;
}) {
  const scene = useThree((state) => state.scene);
  const registerBackground = useOptionalRenderPipeline()?.registerBackground;
  const { setMessage } = useViewportServices();
  const sync = useRef<() => void>(null);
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
    let active = true;
    function reportFailure() {
      if (active) fail();
    }
    if (!url) {
      reportFailure();
      return () => setMessage(MESSAGE_ID, null);
    }
    let panorama: Texture | undefined;
    let detach: (() => void) | undefined;
    function syncBackground() {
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
    sync.current = syncBackground;
    const texture = new TextureLoader().load(
      url,
      (loaded) => {
        if (!active) return;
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
        panorama = loaded;
        syncBackground();
      },
      undefined,
      reportFailure,
    );
    return () => {
      active = false;
      sync.current = null;
      detach?.();
      texture.dispose();
      setMessage(MESSAGE_ID, null);
    };
  }, [registerBackground, scene, setMessage, url]);
  useLayoutEffect(() => {
    sync.current?.();
  }, [presentation, preparing, visible]);
  return null;
}
