"use client";

import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useRef } from "react";
import { WebGLRenderer } from "three";
import { createWebGlGroupFocus } from "./create-webgl-group-focus";
import { useOptionalRenderPipeline } from "./render-pipeline-provider";

export function GroupFocusFog() {
  const scene = useThree((state) => state.scene);
  const renderer = useThree((state) => state.gl);
  const invalidate = useThree((state) => state.invalidate);
  const enableGroupFocus = useOptionalRenderPipeline()?.enableGroupFocus;
  const resource = useRef<ReturnType<typeof createWebGlGroupFocus> | null>(
    null,
  );
  useEffect(() => {
    if (enableGroupFocus) return enableGroupFocus();
    if (!(renderer instanceof WebGLRenderer)) return;
    const effect = createWebGlGroupFocus(renderer, scene);
    resource.current = effect;
    invalidate();
    return () => {
      resource.current = null;
      effect.dispose();
      invalidate();
    };
  }, [enableGroupFocus, invalidate, renderer, scene]);
  useFrame(({ camera }) => resource.current?.draw(camera));
  return null;
}
