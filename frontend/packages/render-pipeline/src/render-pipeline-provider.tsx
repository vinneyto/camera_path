"use client";
import { useFrame, useThree } from "@react-three/fiber";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  type PropsWithChildren,
} from "react";
import { Layers, type ToneMapping } from "three";
import { color, min, pass as scenePass, uniform, vec4 } from "three/tsl";
import {
  PerspectiveCamera,
  RenderPipeline,
  Scene,
  WebGPURenderer,
  type Node,
  type Texture,
} from "three/webgpu";

import { compositeDepthTestedPremultipliedOver } from "./composite-depth-tested-premultiplied-over";
import { compositePreSplatAreas } from "./composite-pre-splat-areas";
import { compositePremultipliedOver } from "./composite-premultiplied-over";
import { createPerspectiveViewDepthNode } from "./create-perspective-view-depth-node";
import { createSceneToneMappingContext } from "./create-scene-tone-mapping-context";
import { createTransparentSceneOutput } from "./create-transparent-scene-output";
import { createWebGpuFxaa } from "./create-webgpu-fxaa";
import { createWebGpuSelectionOutline } from "./create-webgpu-selection-outline";
import {
  GROUP_FOCUS_FOG_COLOR,
  GROUP_FOCUS_FOG_STRENGTH,
  GROUP_FOCUS_OUTSIDE_LAYER,
} from "./group-focus-layer";
import {
  RENDER_PIPELINE_OVERLAY_LAYER,
  RENDER_PIPELINE_PRE_SPLAT_TRANSPARENT_LAYER,
  RENDER_PIPELINE_SCENE_LAYER,
  RENDER_PIPELINE_DECORATION_LAYER,
  RENDER_PIPELINE_AREA_MEASUREMENT_LAYER,
} from "./render-pipeline-scene-layers";
import type {
  RenderPipelineContextValue,
  RenderPipelineEffect,
  RenderPipelineEffectOptions,
  RenderPipelineEffectTransform,
  RenderPipelineLayer,
  RenderPipelineLayerOptions,
} from "./render-pipeline-types";

interface PipelineResources {
  areaMeasurements: ReturnType<typeof scenePass>;
  background: ReturnType<typeof scenePass>;
  backgroundScene: Scene;
  backgroundVisibility: {
    node: ReturnType<typeof uniform<"float">>;
    setVisible(visible: boolean): void;
  };
  effectDisposers: (() => void)[];
  fxaa?: ReturnType<typeof createWebGpuFxaa>;
  opaque: ReturnType<typeof scenePass>;
  outsideGroup: ReturnType<typeof scenePass>;
  overlay: ReturnType<typeof scenePass>;
  pipeline: RenderPipeline;
  preSplatTransparent: ReturnType<typeof scenePass>;
  selectionOutline: ReturnType<typeof createWebGpuSelectionOutline>;
  transparent: ReturnType<typeof scenePass>;
}

const RenderPipelineContext = createContext<RenderPipelineContextValue | null>(
  null,
);

export function RenderPipelineProvider({
  children,
  sceneToneMapping,
}: PropsWithChildren<{ sceneToneMapping?: ToneMapping }>) {
  const camera = useThree((state) => state.camera);
  const renderer = useThree((state) => state.gl);
  const scene = useThree((state) => state.scene);
  const layersRef = useRef(new Map<symbol, RenderPipelineLayer>());
  const effectsRef = useRef(new Map<symbol, RenderPipelineEffect>());
  const frameGuards = useRef(new Set<() => boolean>());
  const frameRenderer = useRef<(draw: () => void) => boolean>(undefined);
  const registerFrameRenderer = useCallback(
    (render: (draw: () => void) => boolean) => {
      if (frameRenderer.current)
        throw new Error("This viewport already has a frame renderer");
      frameRenderer.current = render;
      return () => {
        if (frameRenderer.current === render) frameRenderer.current = undefined;
      };
    },
    [],
  );
  const registerFrameGuard = useCallback((handler: () => boolean) => {
    frameGuards.current.add(handler);
    return () => frameGuards.current.delete(handler);
  }, []);
  const afterRenderRef = useRef(new Set<() => void>());
  const registerAfterRender = useCallback((handler: () => void) => {
    afterRenderRef.current.add(handler);
    return () => afterRenderRef.current.delete(handler);
  }, []);
  const nextSequenceRef = useRef(0);
  const resourcesRef = useRef<PipelineResources | null>(null);
  const areaMeasurementCount = useRef(0);
  const groupFocusCount = useRef(0);
  const isGroupFocusEnabled = useCallback(
    () => groupFocusCount.current > 0,
    [],
  );
  const selectionOutlineCount = useRef(0);
  const enableSelectionOutline = useCallback(() => {
    selectionOutlineCount.current++;
    return () => {
      selectionOutlineCount.current--;
    };
  }, []);
  const outlineColor = useRef<string | null>(null);
  const setSelectionOutlineColor = useCallback((color: string) => {
    outlineColor.current = color;
    resourcesRef.current?.selectionOutline.setColor(color);
  }, []);
  const backgroundTexture = useRef<Texture | null>(null);

  if (!(renderer instanceof WebGPURenderer)) {
    throw new TypeError(
      "RenderPipelineCanvas requires Three.js WebGPURenderer",
    );
  }

  // These callbacks are registered by imperative pipeline consumers. Their
  // identity must stay stable until the matching unregister cleanup runs.
  const rebuildOutput = useCallback(() => {
    const resources = resourcesRef.current;
    if (resources === null) return;
    const layers = [...layersRef.current.values()].sort(
      (left, right) =>
        left.order - right.order || left.sequence - right.sequence,
    );
    let output: Node<"vec4"> =
      areaMeasurementCount.current > 0
        ? compositePreSplatAreas(
            resources.opaque,
            resources.preSplatTransparent,
            resources.areaMeasurements,
          )
        : compositeDepthTestedPremultipliedOver(
            resources.opaque,
            resources.preSplatTransparent,
            resources.opaque.getViewZNode(),
            resources.preSplatTransparent.getViewZNode(),
          );
    if (groupFocusCount.current > 0) {
      const outside = resources.outsideGroup;
      const coverage = outside.getTextureNode().a.mul(GROUP_FOCUS_FOG_STRENGTH);
      output = compositeDepthTestedPremultipliedOver(
        output,
        vec4(color(GROUP_FOCUS_FOG_COLOR).mul(coverage), coverage),
        resources.opaque.getViewZNode(),
        outside.getViewZNode(),
      );
    }
    // Keep selection changes out of graph rebuilds and composite under splats.
    output = compositePremultipliedOver(
      output,
      resources.selectionOutline.node,
    );
    let sceneDepth: Node<"float"> = resources.opaque.getTextureNode("depth").r;
    for (const layer of layers) {
      output = compositePremultipliedOver(output, layer.node);
      if (layer.depth !== undefined) sceneDepth = min(sceneDepth, layer.depth);
    }
    let withEffects = compositePremultipliedOver(output, resources.transparent);
    sceneDepth = min(
      sceneDepth,
      resources.transparent.getTextureNode("depth").r,
    );
    const effects = [...effectsRef.current.values()].sort(
      (left, right) =>
        left.order - right.order || left.sequence - right.sequence,
    );
    const effectDisposers: (() => void)[] = [];
    try {
      for (const effect of effects) {
        withEffects = effect.transform(withEffects, sceneDepth, (dispose) => {
          effectDisposers.push(dispose);
        });
      }
      // Composite the background once, without contributing any scene depth.
      resources.backgroundScene.background = backgroundTexture.current;
      if (backgroundTexture.current !== null) {
        withEffects = compositePremultipliedOver(
          resources.background
            .getTextureNode()
            .mul(resources.backgroundVisibility.node),
          withEffects,
        );
      }
      const fxaa = createWebGpuFxaa(
        compositePremultipliedOver(withEffects, resources.overlay),
      );
      resources.pipeline.outputNode = fxaa.node;
      resources.fxaa = fxaa;
      effectDisposers.push(fxaa.dispose);
      resources.pipeline.needsUpdate = true;
    } catch (error) {
      for (const dispose of effectDisposers.reverse()) dispose();
      throw error;
    }
    // The next render can only use the new graph. Retire the old effects in
    // reverse order so a downstream effect releases its resources first.
    const previousDisposers = resources.effectDisposers;
    resources.effectDisposers = effectDisposers;
    for (const dispose of previousDisposers.reverse()) dispose();
  }, []);

  const enableAreaMeasurements = useCallback(() => {
    // Keep the extra pass out of the render graph when no area is mounted.
    if (++areaMeasurementCount.current === 1) rebuildOutput();
    return () => {
      if (--areaMeasurementCount.current === 0) rebuildOutput();
    };
  }, [rebuildOutput]);

  const enableGroupFocus = useCallback(() => {
    if (++groupFocusCount.current === 1) rebuildOutput();
    return () => {
      if (--groupFocusCount.current === 0) rebuildOutput();
    };
  }, [rebuildOutput]);

  const setBackgroundVisibility = useCallback((visible: boolean) => {
    resourcesRef.current?.backgroundVisibility.setVisible(visible);
  }, []);
  const registerBackground = useCallback(
    (texture: Texture) => {
      backgroundTexture.current = texture;
      setBackgroundVisibility(true);
      rebuildOutput();
      return () => {
        if (backgroundTexture.current !== texture) return;
        backgroundTexture.current = null;
        rebuildOutput();
      };
    },
    [rebuildOutput, setBackgroundVisibility],
  );

  const getOpaqueViewDepth = useCallback(
    (screenUv: Node): Node<"float"> => {
      const resources = resourcesRef.current;
      if (resources === null) {
        throw new Error(
          "Render pipeline depth is unavailable before pipeline initialization",
        );
      }
      if (!(camera instanceof PerspectiveCamera)) {
        throw new TypeError(
          "Render pipeline depth requires a PerspectiveCamera",
        );
      }
      const perspectiveDepth = resources.opaque
        .getTextureNode("depth")
        .sample(screenUv);
      return createPerspectiveViewDepthNode(perspectiveDepth, camera);
    },
    [camera],
  );

  const registerLayer = useCallback(
    (node: Node<"vec4">, options: RenderPipelineLayerOptions = {}) => {
      const key = Symbol("render-pipeline-layer");
      layersRef.current.set(key, {
        depth: options.depth,
        node,
        order: options.order ?? 0,
        sequence: nextSequenceRef.current++,
      });
      rebuildOutput();
      return () => {
        layersRef.current.delete(key);
        rebuildOutput();
      };
    },
    [rebuildOutput],
  );

  const registerEffect = useCallback(
    (
      transform: RenderPipelineEffectTransform,
      options: RenderPipelineEffectOptions = {},
    ) => {
      const key = Symbol("render-pipeline-effect");
      effectsRef.current.set(key, {
        order: options.order ?? 0,
        sequence: nextSequenceRef.current++,
        transform,
      });
      rebuildOutput();
      return () => {
        effectsRef.current.delete(key);
        rebuildOutput();
      };
    },
    [rebuildOutput],
  );

  // The Gaussian backend owns GPU resources for this imperative context.
  // A provider rerender is not a new renderer, camera or pipeline lease.
  const value = useMemo<RenderPipelineContextValue>(
    () => ({
      isGroupFocusEnabled,
      camera,
      enableAreaMeasurements,
      enableGroupFocus,
      enableSelectionOutline,
      setSelectionOutlineColor,
      registerBackground,
      setBackgroundVisibility,
      getOpaqueViewDepth,
      registerAfterRender,
      registerFrameGuard,
      registerFrameRenderer,
      registerEffect,
      registerLayer,
      renderer,
    }),
    [
      isGroupFocusEnabled,
      camera,
      enableAreaMeasurements,
      enableGroupFocus,
      enableSelectionOutline,
      setSelectionOutlineColor,
      registerBackground,
      setBackgroundVisibility,
      getOpaqueViewDepth,
      registerAfterRender,
      registerFrameGuard,
      registerEffect,
      registerLayer,
      renderer,
      registerFrameRenderer,
    ],
  );

  useLayoutEffect(() => {
    const sceneLayers = new Layers();
    sceneLayers.set(RENDER_PIPELINE_SCENE_LAYER);
    const overlayLayers = new Layers();
    overlayLayers.set(RENDER_PIPELINE_OVERLAY_LAYER);
    const preSplatLayers = new Layers();
    preSplatLayers.set(RENDER_PIPELINE_PRE_SPLAT_TRANSPARENT_LAYER);
    preSplatLayers.enable(RENDER_PIPELINE_DECORATION_LAYER);
    const areaLayers = new Layers();
    areaLayers.set(RENDER_PIPELINE_AREA_MEASUREMENT_LAYER);

    const opaque = scenePass(scene, camera);
    opaque.opaque = true;
    opaque.transparent = false;
    opaque.setLayers(sceneLayers);
    const outsideLayers = new Layers();
    outsideLayers.set(GROUP_FOCUS_OUTSIDE_LAYER);
    const outsideGroup = scenePass(scene, camera);
    outsideGroup.transparent = false;
    outsideGroup.setLayers(outsideLayers);

    const preSplatTransparent = scenePass(scene, camera);
    preSplatTransparent.opaque = false;
    preSplatTransparent.transparent = true;
    preSplatTransparent.setLayers(preSplatLayers);

    const areaMeasurements = scenePass(scene, camera);
    areaMeasurements.opaque = false;
    areaMeasurements.transparent = true;
    areaMeasurements.setLayers(areaLayers);

    const transparent = scenePass(scene, camera);
    transparent.opaque = false;
    transparent.transparent = true;
    transparent.setLayers(sceneLayers);

    // Match the per-material mesh output without grading splats, background,
    // or decorations in the final composite.
    if (sceneToneMapping !== undefined) {
      opaque.contextNode = createSceneToneMappingContext(
        sceneToneMapping,
        opaque.renderTarget,
      );
    }
    transparent.contextNode = createSceneToneMappingContext(
      sceneToneMapping,
      transparent.renderTarget,
      createTransparentSceneOutput(getOpaqueViewDepth, isGroupFocusEnabled),
    );

    const overlay = scenePass(scene, camera);
    overlay.opaque = false;
    overlay.transparent = true;
    overlay.setLayers(overlayLayers);

    const backgroundScene = new Scene();
    const background = scenePass(backgroundScene, camera);
    const pipeline = new RenderPipeline(renderer, opaque);
    pipeline.outputColorTransform = false;
    const selectionOutline = createWebGpuSelectionOutline(
      scene,
      camera,
      opaque,
    );
    if (outlineColor.current !== null)
      selectionOutline.setColor(outlineColor.current);
    const backgroundOpacity = uniform(1);
    const resources: PipelineResources = {
      areaMeasurements,
      background,
      backgroundScene,
      backgroundVisibility: {
        node: backgroundOpacity,
        setVisible: (visible) => {
          backgroundOpacity.value = Number(visible);
        },
      },
      effectDisposers: [],
      opaque,
      outsideGroup,
      overlay,
      pipeline,
      preSplatTransparent,
      selectionOutline,
      transparent,
    };
    resourcesRef.current = resources;
    rebuildOutput();
    return () => {
      resourcesRef.current = null;
      pipeline.dispose();
      for (const dispose of resources.effectDisposers.reverse()) dispose();
      selectionOutline.dispose();
      background.dispose();
      opaque.dispose();
      outsideGroup.dispose();
      preSplatTransparent.dispose();
      areaMeasurements.dispose();
      transparent.dispose();
      overlay.dispose();
    };
  }, [
    camera,
    getOpaqueViewDepth,
    isGroupFocusEnabled,
    rebuildOutput,
    renderer,
    scene,
    sceneToneMapping,
  ]);

  useFrame(() => {
    if (resourcesRef.current) {
      for (const canSubmit of frameGuards.current) if (!canSubmit()) return;
      resourcesRef.current.selectionOutline.setEnabled(
        selectionOutlineCount.current > 0,
      );
      const { pipeline, fxaa } = resourcesRef.current;
      fxaa?.resize(renderer);
      const draw = () => pipeline.render();
      if (frameRenderer.current) {
        if (!frameRenderer.current(draw)) return;
      } else draw();
      afterRenderRef.current.forEach((fn) => fn());
    }
  }, 1);

  return (
    <RenderPipelineContext.Provider value={value}>
      {children}
    </RenderPipelineContext.Provider>
  );
}

export function useRenderPipeline(): RenderPipelineContextValue {
  const value = useOptionalRenderPipeline();
  if (value === null) {
    throw new Error(
      "useRenderPipeline must be used inside RenderPipelineCanvas",
    );
  }
  return value;
}

export function useOptionalRenderPipeline(): RenderPipelineContextValue | null {
  return useContext(RenderPipelineContext);
}
