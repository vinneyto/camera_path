"use client";

import { useThree } from "@react-three/fiber";
import { useLayoutEffect } from "react";
import { WebGLRenderer } from "three";
import { createWebGlGroupFocus } from "./create-webgl-group-focus";
import { useOptionalRenderPipeline } from "./render-pipeline-provider";

export function GroupFocusFog() {
  const scene = useThree((state) => state.scene);
  const renderer = useThree((state) => state.gl);
  const invalidate = useThree((state) => state.invalidate);
  const enableGroupFocus = useOptionalRenderPipeline()?.enableGroupFocus;
  useLayoutEffect(() => {
    if (enableGroupFocus) return enableGroupFocus();
    if (!(renderer instanceof WebGLRenderer)) return;
    const effect = createWebGlGroupFocus(renderer, scene);
    invalidate();
    return () => {
      effect.dispose();
      invalidate();
    };
  }, [enableGroupFocus, invalidate, renderer, scene]);
  return null;
}
