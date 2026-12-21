"use client";

import { useOptionalRenderPipeline } from "@camera-path/render-pipeline";
import { useThree } from "@react-three/fiber";
import { useEffectEvent, useLayoutEffect, useRef } from "react";
import {
  EquirectangularReflectionMapping,
  SRGBColorSpace,
  TextureLoader,
} from "three";
import { useViewportServices } from "./viewport-provider";

const MESSAGE_ID = "scene.skybox";

export function PanoramaBackground({
  url,
  presentation,
  onReady,
  onError,
}: {
  url: string | null;
  presentation?: object;
  onReady?: () => void;
  onError?: (error: Error) => void;
}) {
  const scene = useThree((state) => state.scene);
  const registerBackground = useOptionalRenderPipeline()?.registerBackground;
  const { setMessage } = useViewportServices();
  const attached = useRef(false);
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
    let detach: (() => void) | undefined;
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
        if (registerBackground) {
          detach = registerBackground(loaded);
        } else {
          const previous = scene.background;
          scene.background = loaded;
          detach = () => {
            if (scene.background === loaded) scene.background = previous;
          };
        }
        attached.current = true;
        ready();
      },
      undefined,
      reportFailure,
    );
    return () => {
      active = false;
      attached.current = false;
      detach?.();
      texture.dispose();
      setMessage(MESSAGE_ID, null);
    };
  }, [registerBackground, scene, setMessage, url]);
  useLayoutEffect(() => {
    if (presentation && attached.current) ready();
  }, [presentation]);
  return null;
}
