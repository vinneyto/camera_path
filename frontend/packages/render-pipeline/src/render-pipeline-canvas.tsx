"use client";
import { Canvas, type CanvasProps } from "@react-three/fiber";
import type { ToneMapping } from "three";

import { configureInteractiveRaycasterLayers } from "./configure-interactive-raycaster-layers";
import { createRenderPipelineEvents } from "./create-render-pipeline-events";
import { createWebGpuRenderer } from "./create-webgpu-renderer";
import { RenderPipelineProvider } from "./render-pipeline-provider";

/** A WebGPU R3F Canvas whose frame output is owned by Three.js RenderPipeline. */
export function RenderPipelineCanvas({
  children,
  events = createRenderPipelineEvents,
  flat,
  onCreated,
  sceneToneMapping,
  ...props
}: Omit<CanvasProps, "gl"> & { sceneToneMapping?: ToneMapping }) {
  return (
    <Canvas
      {...props}
      events={events}
      flat={sceneToneMapping !== undefined || flat}
      gl={createWebGpuRenderer}
      onCreated={(state) => {
        configureInteractiveRaycasterLayers(state.raycaster);
        onCreated?.(state);
      }}
    >
      <RenderPipelineProvider sceneToneMapping={sceneToneMapping}>
        {children}
      </RenderPipelineProvider>
    </Canvas>
  );
}
